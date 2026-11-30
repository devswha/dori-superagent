import { readFileSync } from "node:fs";
import { need, one, textOf, type Args } from "./cli-args.ts";
import type { Deps } from "./harness.ts";
import { Refusal } from "./refusal.ts";
import {
  fapClaimAll,
  fapClose,
  fapInterrupt,
  fapModel,
  fapReports,
  fapSend,
  fapStart,
  fapState,
  fapWatch,
  type Delivery,
} from "./runtime/fap/lanes.ts";

const DELIVERIES: readonly Delivery[] = ["auto", "follow_up", "steer"];

/**
 * `dori fap <start|claim|send|reports|watch|model|interrupt|state|close>`: lanes through Ovis's agent protocol (spike,
 * docs/fap-lanes.md). Each prints one JSON line, so a lead reads it as data.
 */
export async function runFap(d: Deps, a: Args, sub: string | undefined): Promise<number> {
  const home = d.store.root,
    key = a.pos[2];
  const print = (value: unknown) => console.log(JSON.stringify(value));
  switch (sub) {
    case "start": {
      const brief = readFileSync(need(one(a, "brief"), "--brief"), "utf8").trimEnd();
      print(await fapStart(home, need(key, "lane key"), brief, need(one(a, "cwd"), "--cwd")));
      return 0;
    }
    case "claim":
      print(await fapClaimAll(home));
      return 0;
    case "send": {
      const delivery = one(a, "delivery");
      if (delivery && !DELIVERIES.includes(delivery as Delivery))
        throw new Refusal(`--delivery is one of ${DELIVERIES.join(", ")}`);
      print(
        await fapSend(home, need(key, "lane key"), await textOf(a), one(a, "key"), delivery as Delivery | undefined),
      );
      return 0;
    }
    case "reports":
      print(await fapReports(home, need(key, "lane key")));
      return 0;
    case "watch": {
      const stop = new AbortController();
      const seconds = Number(one(a, "seconds") ?? "60");
      setTimeout(() => stop.abort(), seconds * 1000);
      await fapWatch(home, stop.signal, {
        report: (lane, id, text) => print({ lane, report: id, text }),
        turnEnd: (lane) => print({ lane, turn_ended: true }),
      });
      return 0;
    }
    case "model": {
      const model = one(a, "model"),
        effort = one(a, "effort");
      print(
        await fapModel(home, need(key, "lane key"), { ...(model ? { model } : {}), ...(effort ? { effort } : {}) }),
      );
      return 0;
    }
    case "interrupt":
      print(await fapInterrupt(home, need(key, "lane key")));
      return 0;
    case "state":
      print(await fapState(home, need(key, "lane key"), Number(one(a, "wait") ?? "0") || undefined));
      return 0;
    case "close":
      print(await fapClose(home, need(key, "lane key")));
      return 0;
    default:
      throw new Refusal("dori fap <start|claim|send|reports|watch|model|interrupt|state|close>");
  }
}
