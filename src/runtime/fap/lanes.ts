import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Refusal } from "../../refusal.ts";
import { fap, fapEvents, type FapReply } from "./client.ts";

/**
 * Lanes as FAP children of the lead (Ovis "Lead agents", FAP design 11): each an omo that edits in its own checkout and
 * its own workspace, given its whole brief as one message, reporting back through FAP, and claimed again by a restarted
 * lead with the secret its open (or last claim) answered. Kept in `$DORI_HOME/fap-lanes.json`.
 */
export type FapLane = { readonly key: string; readonly session: string; claim: string; cursor: string };

const file = (home: string) => join(home, "fap-lanes.json");
export const fapLanes = (home: string): FapLane[] =>
  existsSync(file(home)) ? (JSON.parse(readFileSync(file(home), "utf8")) as FapLane[]) : [];
const save = (home: string, lanes: readonly FapLane[]) =>
  writeFileSync(file(home), JSON.stringify(lanes, null, 2), { mode: 0o600 });
const refused = (r: FapReply): string | null => (r.kind === "refusal" ? `${r.error?.code}: ${r.error?.message}` : null);
function laneOf(home: string, key: string): FapLane {
  const lane = fapLanes(home).find((l) => l.key === key);
  if (!lane) throw new Refusal(`no FAP lane ${key}`);
  return lane;
}

/** Opens lane `key`: omo in write mode in `cwd` (a git checkout), in a new workspace named after it, its brief sent whole. */
export async function fapStart(home: string, key: string, brief: string, cwd: string): Promise<FapLane> {
  const opened = await fap("open", {
    harness: "omo",
    wire: "terminal",
    key,
    cwd: resolve(cwd),
    task: brief,
    mode: "write",
    env: { DORI_LANE: key, DORI_HOME: home, DORI_RUNTIME: "fap" },
    place: { workspace: "new", name: key },
  });
  const why = refused(opened);
  if (why) throw new Refusal(`lane ${key} did not open: ${why}`);
  const session = (opened["session"] as { address: string }).address;
  const lane: FapLane = { key, session, claim: String(opened["claim"] ?? ""), cursor: "0" };
  save(home, [...fapLanes(home).filter((l) => l.key !== key), lane]);
  return lane;
}

/** A restarted lead takes back every lane an earlier run of it opened; each claim turns its secret over. */
export async function fapClaimAll(home: string): Promise<Record<string, string>> {
  const lanes = fapLanes(home),
    out: Record<string, string> = {};
  for (const lane of lanes) {
    const r = await fap("claim", { session: lane.session, secret: lane.claim });
    out[lane.key] = refused(r) ?? "claimed";
    if (r.kind === "claimed") lane.claim = String(r["claim"]);
  }
  save(home, lanes);
  return out;
}

/** Sends `text` (several lines welcome) to lane `key` as its next task. */
export async function fapSend(home: string, key: string, text: string, msgKey?: string): Promise<FapReply> {
  return fap("send", { session: laneOf(home, key).session, task: text, ...(msgKey ? { key: msgKey } : {}) });
}
export const fapInterrupt = (home: string, key: string) => fap("interrupt", { session: laneOf(home, key).session });
export const fapClose = (home: string, key: string) => fap("close", { session: laneOf(home, key).session });
export const fapModel = (home: string, key: string, pick: { model?: string; effort?: string }) =>
  fap("model", { session: laneOf(home, key).session, ...pick });
export const fapState = (home: string, key: string, waitS?: number) =>
  fap("read", { session: laneOf(home, key).session, what: "state", ...(waitS ? { wait_s: waitS } : {}) });

/** The reports lane `key` sent since they were last read, oldest first; the cursor is kept. */
export async function fapReports(home: string, key: string): Promise<{ id: number; text: string }[]> {
  const lanes = fapLanes(home);
  const lane = lanes.find((l) => l.key === key);
  if (!lane) throw new Refusal(`no FAP lane ${key}`);
  const r = await fap("read", { session: lane.session, what: "reports", cursor: lane.cursor });
  const why = refused(r);
  if (why) throw new Refusal(`reports of ${key}: ${why}`);
  lane.cursor = String(r["next"]);
  save(home, lanes);
  return (r["items"] as { id: number; text: { text: string } }[]).map((i) => ({ id: i.id, text: i.text.text }));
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
  const keyOf = (session: unknown) => fapLanes(home).find((l) => l.session === session)?.key;
  const pending: Promise<void>[] = [];
  await fapEvents(
    {},
    (line) => {
      const key = keyOf(line["session"]);
      if (line.kind === "event" && key && line["type"] === "report")
        pending.push(
          fapReports(home, key).then((items) => {
            for (const i of items) on.report(key, i.id, i.text);
          }),
        );
      if (line.kind === "event" && key && line["type"] === "turn_ended") on.turnEnd?.(key);
      if (line.kind === "missed")
        for (const lane of fapLanes(home))
          pending.push(
            fapReports(home, lane.key)
              .then((items) => {
                for (const i of items) on.report(lane.key, i.id, i.text);
              })
              .catch(() => undefined),
          );
    },
    signal,
  );
  await Promise.all(pending);
}

/** A lane's own report to its lead (`dori report` inside a lane Ovis opened through FAP). */
export async function fapReportUp(text: string, key?: string): Promise<void> {
  const r = await fap("report", { text, ...(key ? { key } : {}) });
  const why = refused(r);
  if (why) throw new Refusal(`report not taken: ${why}`);
}
