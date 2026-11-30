import { readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * FAP (the Sisyphus Labs spec, as Ovis serves it: docs/fap.md there) as Dori calls it: one JSON line out, one back, on
 * the Ovis hub's private socket, with the spec's call names (`thread_create`, `thread_send`, ...) and envelope
 * (`{kind: "ok", ...}` or `{kind: "error", error}`), Ovis's own facts under `ovis`. A lane Ovis opened carries its run's
 * token (OVIS_AGENT_SOCKET, OVIS_AGENT_TOKEN_FILE); the lead, in an hc pane, calls with no token and Ovis proves its pane
 * from the socket's peer (`principal: "pane"`).
 */
export type FapReply = Record<string, unknown> & {
  readonly kind?: string;
  readonly error?: { code: string; message: string; details?: { ovis_code?: string } };
};

/** Why a call was refused, as Ovis's own code (`not_owner`, `busy`, ...) where it gave one; null on success. */
export const refusedWhy = (r: FapReply): string | null =>
  r.kind === "error" ? `${r.error?.details?.ovis_code ?? r.error?.code}: ${r.error?.message}` : null;

const CONTRACT = "fap";
const UNANSWERED: FapReply = { kind: "error", error: { code: "device_unavailable", message: "Ovis did not answer." } };
let next = 1;

/** The hub socket and who calls: the run's token when this process has one, else this hc pane. */
function authority(env: NodeJS.ProcessEnv = process.env): { socket: string; who: Record<string, unknown> } {
  const socket = env["OVIS_AGENT_SOCKET"],
    tokenFile = env["OVIS_AGENT_TOKEN_FILE"];
  if (socket && tokenFile) return { socket, who: { token: readFileSync(tokenFile, "utf8").trim() } };
  const state = env["OVIS_STATE_DIR"] ?? join(env["XDG_STATE_HOME"] ?? join(homedir(), ".local", "state"), "ovis");
  const hint = env["HC_TERMINAL_ID"];
  return {
    socket: env["DORI_FAP_SOCKET"] ?? join(state, "agent-tools", "hub.sock"),
    who: { principal: "pane", ...(hint ? { pane_hint: hint } : {}) },
  };
}

/** Lines from the hub until it closes the connection, the caller stops, or `onLine` answers false. */
function lines(request: object, onLine: (line: FapReply) => boolean, signal?: AbortSignal): Promise<void> {
  const { socket, who } = authority();
  return new Promise((done) => {
    let buffer = "";
    const s = createConnection(socket);
    const end = () => {
      s.destroy();
      done();
    };
    signal?.addEventListener("abort", end, { once: true });
    s.setEncoding("utf8");
    s.on("connect", () => s.write(`${JSON.stringify({ contract: CONTRACT, id: next++, ...who, ...request })}\n`));
    s.on("data", (chunk: string) => {
      buffer += chunk;
      for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        if (!onLine(JSON.parse(line) as FapReply)) return end();
      }
    });
    s.on("close", () => done());
    s.on("error", () => {
      onLine(UNANSWERED);
      done();
    });
  });
}

/** One call; a refusal comes back as the reply, never thrown, so the caller decides per code. */
export async function fap(verb: string, args: object): Promise<FapReply> {
  let reply: FapReply = UNANSWERED;
  await lines({ verb, args }, (line) => {
    reply = line;
    return false;
  });
  return reply;
}

/** The events stream of this caller's own children: each line's `kind` is the event (`report`, `turn_ended`, `missed`, ...). */
export const fapEvents = (args: object, onLine: (line: FapReply) => void, signal: AbortSignal): Promise<void> =>
  lines(
    { verb: "events", args },
    (line) => {
      onLine(line);
      return !signal.aborted;
    },
    signal,
  );
