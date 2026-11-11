// The duty loop's half of a remote lane: the entries it appended to its report file, applied here. See docs/remote-lanes.md.
import type { Deps } from "./harness.ts";
import { sendOrThrow, tellLead } from "./inbox.ts";
import { ready, report } from "./lanes.ts";
import { ovisOf, parseRemoteReports, remoteReportPath } from "./remote-lanes.ts";
import { Refusal } from "./refusal.ts";
import type { Lane } from "./store-types.ts";

export type RemoteEvent = { lane: string; action: string; detail?: string };

/**
 * Reads a remote lane's report file on its PC and applies the entries not applied yet through the usual report and
 * ready, so the lead hears of it as of a local lane. An entry is counted only once applied. A READY without text or
 * evidence is sent back to the lane. Throws when the PC cannot be read.
 */
export async function pullRemote(d: Deps, lane: Lane): Promise<RemoteEvent[]> {
  const remote = lane.remote;
  if (!remote) return [];
  const text = await ovisOf(d).readFile(remote.machine, remoteReportPath(lane.key));
  if (text === null) return [];
  const entries = parseRemoteReports(text);
  const events: RemoteEvent[] = [];
  for (let at = remote.applied; at < entries.length; at++) {
    const now = d.store.lane(lane.key);
    if (!now?.remote || now.remote.applied > at || (now.status !== "working" && now.status !== "waiting")) break;
    now.remote.applied = at + 1;
    d.store.saveLane(now);
    const entry = entries[at]!;
    if (entry.kind === "report") {
      await report(
        d,
        lane.key,
        entry.text || "(empty report)",
        entry.status ?? (now.status === "waiting" ? "waiting" : undefined),
      );
      events.push({ lane: lane.key, action: "remote-report" });
      continue;
    }
    try {
      await ready(d, lane.key, entry.text, entry.evidence);
      events.push({ lane: lane.key, action: "remote-ready" });
      break;
    } catch (e) {
      if (!(e instanceof Refusal)) throw e;
      events.push({ lane: lane.key, action: "remote-ready-refused", detail: e.message });
      await tellLane(
        d,
        lane.key,
        `Your READY in ${remoteReportPath(lane.key)} was not accepted (${e.message}). Append a new READY entry with the final answer and at least one "evidence: <link>" line, then "## END".`,
      );
    }
  }
  return events;
}

async function tellLane(d: Deps, key: string, text: string): Promise<void> {
  try {
    await sendOrThrow(d, key, text, "duty");
  } catch (e) {
    await tellLead(
      d,
      `[REMOTE ${key}] could not tell the lane its READY was refused: ${e instanceof Error ? e.message : String(e)}`,
      "duty",
    );
  }
}
