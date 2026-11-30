import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Refusal } from "../../refusal.ts";
import { fap, fapEvents, refusedWhy, type FapReply } from "./client.ts";

/**
 * Lanes as FAP threads of the lead (Ovis "Lead agents", FAP design 11): each an omo that edits in its own checkout and
 * its own workspace, given its whole brief as one message, reporting back through `ovis_report`, and claimed again by a
 * restarted lead with the secret its create (or last claim) answered. Kept in `$DORI_HOME/fap-lanes.json`.
 */
export type FapLane = { readonly key: string; readonly session: string; claim: string; cursor: string };
/** How a message meets a lane that is working: `auto` waits behind its turn in Ovis's queue (FAP `follow_up`). */
export type Delivery = "auto" | "follow_up" | "steer";

const file = (home: string) => join(home, "fap-lanes.json");
export const fapLanes = (home: string): FapLane[] =>
  existsSync(file(home)) ? (JSON.parse(readFileSync(file(home), "utf8")) as FapLane[]) : [];
const save = (home: string, lanes: readonly FapLane[]) =>
  writeFileSync(file(home), JSON.stringify(lanes, null, 2), { mode: 0o600 });
const ovisOf = (r: FapReply) => (r["ovis"] ?? {}) as Record<string, unknown>;
function laneOf(home: string, key: string): FapLane {
  const lane = fapLanes(home).find((l) => l.key === key);
  if (!lane) throw new Refusal(`no FAP lane ${key}`);
  return lane;
}

/** Opens lane `key`: omo in write mode in `cwd` (a git checkout), in a new workspace named after it, its brief sent whole. */
export async function fapStart(home: string, key: string, brief: string, cwd: string): Promise<FapLane> {
  const opened = await fap("thread_create", {
    harness: "omo",
    wire: "terminal",
    name: key,
    idempotency_key: key,
    cwd: resolve(cwd),
    prompt: brief,
    permission_preset: "full-access",
    env: { DORI_LANE: key, DORI_HOME: home, DORI_RUNTIME: "fap" },
    place: { workspace: "new", name: key },
  });
  const why = refusedWhy(opened);
  if (why) throw new Refusal(`lane ${key} did not open: ${why}`);
  const session = String((opened["thread"] as { thread: string }).thread);
  const lane: FapLane = { key, session, claim: String(ovisOf(opened)["claim"] ?? ""), cursor: "0" };
  save(home, [...fapLanes(home).filter((l) => l.key !== key), lane]);
  if (typeof opened["warning"] === "string")
    throw new Refusal(`lane ${key} opened as ${session}, but: ${opened["warning"]}`);
  return lane;
}

/** A restarted lead takes back every lane an earlier run of it opened; each claim turns its secret over. */
export async function fapClaimAll(home: string): Promise<Record<string, string>> {
  const lanes = fapLanes(home),
    out: Record<string, string> = {};
  for (const lane of lanes) {
    const r = await fap("ovis_claim", { thread: lane.session, secret: lane.claim });
    out[lane.key] = refusedWhy(r) ?? "claimed";
    if (r.kind === "ok") lane.claim = String(ovisOf(r)["claim"]);
  }
  save(home, lanes);
  return out;
}

/** Sends `text` (several lines welcome) to lane `key` as its next task. */
export async function fapSend(
  home: string,
  key: string,
  text: string,
  msgKey?: string,
  delivery?: Delivery,
): Promise<FapReply> {
  return fap("thread_send", {
    thread: laneOf(home, key).session,
    message: text,
    ...(msgKey ? { idempotency_key: msgKey } : {}),
    ...(delivery ? { delivery } : {}),
  });
}
export const fapInterrupt = (home: string, key: string) =>
  fap("thread_interrupt", { thread: laneOf(home, key).session });
export const fapClose = (home: string, key: string) => fap("thread_close", { thread: laneOf(home, key).session });
/** Sets lane `key`'s model and reasoning level; with neither, lists the models omo offers. */
export async function fapModel(
  home: string,
  key: string,
  pick: { model?: string; effort?: string },
): Promise<FapReply[]> {
  const thread = laneOf(home, key).session;
  const out: FapReply[] = [];
  if (pick.model) out.push(await fap("thread_set_model", { thread, model: pick.model }));
  if (pick.effort) out.push(await fap("thread_set_reasoning", { thread, level: pick.effort }));
  if (out.length === 0) out.push(await fap("models", { harness: "omo" }));
  return out;
}
export const fapState = (home: string, key: string, waitS?: number) =>
  fap("thread_read", { thread: laneOf(home, key).session, what: "state", ...(waitS ? { wait_ms: waitS * 1000 } : {}) });

/** The reports lane `key` sent since they were last read, oldest first; the cursor is kept. */
export async function fapReports(home: string, key: string): Promise<{ id: number; text: string }[]> {
  const lanes = fapLanes(home);
  const lane = lanes.find((l) => l.key === key);
  if (!lane) throw new Refusal(`no FAP lane ${key}`);
  const r = await fap("thread_read", { thread: lane.session, what: "reports", cursor: lane.cursor });
  const why = refusedWhy(r);
  if (why) throw new Refusal(`reports of ${key}: ${why}`);
  const page = ovisOf(r);
  lane.cursor = String(page["next"]);
  save(home, lanes);
  return (page["items"] as { id: number; text: { text: string } }[]).map((i) => ({ id: i.id, text: i.text.text }));
}

/**
 * Waits on the lead's event stream and hands each new report to `on.report`, by lane key, until `signal` aborts. A lane's
 * turn ending is handed over too (`on.turnEnd`), the moment a held inbox could be flushed instead of polling.
 */
export async function fapWatch(
  home: string,
  signal: AbortSignal,
  on: { report: (key: string, id: number, text: string) => void; turnEnd?: (key: string) => void },
): Promise<void> {
  const keyOf = (thread: unknown) => fapLanes(home).find((l) => l.session === thread)?.key;
  const pending: Promise<void>[] = [];
  const hand = (key: string) =>
    fapReports(home, key).then((items) => {
      for (const i of items) on.report(key, i.id, i.text);
    });
  await fapEvents(
    {},
    (line) => {
      const key = keyOf(line["thread"]);
      if (key && line.kind === "report") pending.push(hand(key));
      if (key && line.kind === "turn_ended") on.turnEnd?.(key);
      if (line.kind === "missed")
        for (const lane of fapLanes(home)) pending.push(hand(lane.key).catch(() => undefined));
    },
    signal,
  );
  await Promise.all(pending);
}

/** A lane's own report to its lead (`dori report` inside a lane Ovis opened through FAP). */
export async function fapReportUp(text: string, key?: string): Promise<void> {
  const why = refusedWhy(await fap("ovis_report", { text, ...(key ? { key } : {}) }));
  if (why) throw new Refusal(`report not taken: ${why}`);
}
