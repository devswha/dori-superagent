// Lanes on another PC (`dori start --machine`): opened, watched and closed through that PC's Ovis (src/runtime/ovis/),
// reporting through a file on their own PC that the duty loop reads. See docs/remote-lanes.md.
import { readFileSync } from "node:fs";
import { shq } from "./delivery.ts";
import { prompt, type Deps } from "./harness.ts";
import { refText } from "./refs.ts";
import { OvisRuntime } from "./runtime/ovis/index.ts";
import type { SessionRef } from "./runtime/types.ts";

export const remoteReportPath = (key: string): string => `~/.dori-lanes/${key}.md`;
export const remoteBriefPath = (key: string): string => `~/.dori-lanes/${key}.brief.md`;

/** Characters of base64 per typed line: text typed before the shell is ready is cut at 4096 per line. */
const KICKOFF_CHUNK = 1000;

/**
 * POSIX shell lines that write the brief to `remoteBriefPath` on that PC, empty its report file (so a READY a former
 * lane of the same key left there is never applied again) and start the agent on the brief. The brief travels as
 * base64, so no character of it is read by the shell, in short lines a terminal never cuts.
 */
export function remoteKickoff(key: string, brief: string, agentCmd: string): string[] {
  const file = remoteBriefPath(key).replace(/^~\//, "$HOME/");
  const b64 = `${file}.b64`;
  const reports = remoteReportPath(key).replace(/^~\//, "$HOME/");
  const data = Buffer.from(brief).toString("base64");
  const kickoff = `Read your brief at ${remoteBriefPath(key)} and execute it. Your lane key is ${key}.`;
  const lines = [`mkdir -p "$HOME/.dori-lanes" && : > "${b64}" && : > "${reports}"`];
  for (let at = 0; at < data.length; at += KICKOFF_CHUNK)
    lines.push(`printf %s ${data.slice(at, at + KICKOFF_CHUNK)} >> "${b64}"`);
  lines.push(`base64 -d < "${b64}" > "${file}" && rm -f "${b64}" && DORI_LANE=${key} ${agentCmd} ${shq(kickoff)}`);
  return lines;
}

export const ovisOf = (d: Deps): OvisRuntime => {
  const rt = d.runtimes.for({ runtime: "ovis", id: "" });
  if (!(rt instanceof OvisRuntime)) throw new Error("the ovis runtime is not an OvisRuntime");
  return rt;
};

/**
 * Opens a workspace on that PC, types the kickoff into its shell and waits until an agent shows up there; a pane where
 * none does is closed again. Not Ovis's own `agent` + `first_message` on create: Ovis types a first message only for
 * the browser page that asked for it.
 */
export async function openRemote(
  d: Deps,
  key: string,
  briefFile: string,
  machine: string,
  cwd: string | undefined,
): Promise<SessionRef> {
  const rt = ovisOf(d);
  const footer = prompt("lane-footer-remote.md", { key, machine, reports: remoteReportPath(key) });
  const brief = `${readFileSync(briefFile, "utf8").trimEnd()}\n\n${footer}`;
  await Bun.write(d.store.briefPath(key), brief);
  const ref = await rt.create({
    name: key,
    role: "lane",
    container: "workspace-root",
    cwd: cwd ?? "",
    env: {},
    machine,
  });
  try {
    for (const line of remoteKickoff(key, brief, rt.agentOf(machine) ?? d.agentCmd)) await rt.start(ref, line);
    const deadline = Date.now() + rt.timing.agentTimeoutMs;
    for (let st = (await rt.probe(ref)).status; st === "shell" || st === "gone"; st = (await rt.probe(ref)).status) {
      if (st === "gone") throw new Error(`${refText(ref)} closed before an agent came up`);
      if (Date.now() >= deadline)
        throw new Error(`no agent came up in ${refText(ref)} within ${rt.timing.agentTimeoutMs / 1000}s`);
      await Bun.sleep(rt.timing.agentEveryMs);
    }
  } catch (e) {
    await rt.close(ref).catch(() => {});
    throw e;
  }
  return ref;
}

export type RemoteEntry =
  | { kind: "report"; status?: "working" | "waiting"; text: string }
  | { kind: "ready"; text: string; evidence: string[] };

/**
 * Complete entries of a remote lane's report file: each starts with a `## REPORT`, `## REPORT waiting|working` or
 * `## READY` line and ends at a `## END` line; a READY names its evidence on `evidence: <link>` lines. An entry still
 * being written (no `## END` yet) is left for the next read; a heading inside an open entry is part of its text.
 */
export function parseRemoteReports(text: string): RemoteEntry[] {
  const entries: RemoteEntry[] = [];
  let head: RegExpExecArray | null = null;
  let body: string[] = [];
  for (const line of text.split("\n")) {
    const m = /^## (REPORT|READY)(?: (working|waiting))?\s*$/.exec(line.trimEnd());
    if (!head && m && !(m[1] === "READY" && m[2])) {
      head = m;
      body = [];
    } else if (head && line.trimEnd() === "## END") {
      if (head[1] === "READY") {
        const evidence = body
          .map((l) => /^evidence:\s*(\S.*)$/i.exec(l.trim())?.[1]?.trim())
          .filter((e): e is string => !!e);
        entries.push({
          kind: "ready",
          text: body
            .filter((l) => !/^evidence:/i.test(l.trim()))
            .join("\n")
            .trim(),
          evidence,
        });
      } else {
        const status = head[2] as "working" | "waiting" | undefined;
        entries.push({ kind: "report", ...(status ? { status } : {}), text: body.join("\n").trim() });
      }
      head = null;
    } else if (head) {
      body.push(line);
    }
  }
  return entries;
}
