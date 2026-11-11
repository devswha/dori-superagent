import { omoScreenIdle, paneStatus } from "../herdr/probe.ts";
import type {
  AgentIdentity,
  AgentStatus,
  CloseScope,
  CreateSpec,
  DeliverOptions,
  DeliverOutcome,
  Key,
  Probe,
  SessionInfo,
  SessionRef,
  SessionRuntime,
  SubmitResult,
} from "../types.ts";
import { type Fetch, OvisClient, OvisError } from "./client.ts";
import type { MachineConfig } from "./machines.ts";

export type OvisTiming = {
  /** How long a started lane's agent may take to show up in its pane, and how often that is asked. */
  readonly agentTimeoutMs: number;
  readonly agentEveryMs: number;
  /** The terminal needs a moment to finish a bracketed paste before an Enter is read as a submit. */
  readonly settleMs: number;
};

const DEFAULT_TIMING: OvisTiming = { agentTimeoutMs: 60_000, agentEveryMs: 1000, settleMs: 400 };
const ENTER_ATTEMPTS = 3;
const SCREEN_LINES = 30;
const OVIS_KEYS: Readonly<Record<Key, string>> = { enter: "Enter", escape: "Escape" };

export function splitId(id: string): { machine: string; pane: string } {
  const at = id.indexOf("@");
  if (at < 1) throw new Error(`${id} is not an ovis pane (<machine>@<pane id>)`);
  return { machine: id.slice(0, at), pane: id.slice(at + 1) };
}

/**
 * Panes on other PCs behind the session runtime interface, each through an Ovis HTTP API (`$DORI_HOME/machines.json`).
 * A ref's id is `<machine>@<pane id>`. Status is Ovis's own agent detection (herdr's words), with the #62 omo screen
 * check; a message is one typed line plus an Enter. A PC that cannot be reached throws: a failed read, never a gone pane.
 */
export class OvisRuntime implements SessionRuntime {
  readonly kind = "ovis";
  private readonly clients = new Map<string, OvisClient>();

  constructor(
    private readonly machines: Readonly<Record<string, MachineConfig>>,
    private readonly fetchFn: Fetch = (url, init) => fetch(url, init),
    readonly timing: OvisTiming = DEFAULT_TIMING,
  ) {}

  agentOf(machine: string): string | undefined {
    return this.machines[machine]?.agent;
  }

  private client(machine: string): OvisClient {
    let c = this.clients.get(machine);
    if (c === undefined) {
      const config = this.machines[machine];
      if (config === undefined) throw new Error(`no machine ${machine} in machines.json`);
      c = new OvisClient(machine, config, this.fetchFn);
      this.clients.set(machine, c);
    }
    return c;
  }

  private at(ref: SessionRef): { c: OvisClient; pane: string } {
    const { machine, pane } = splitId(ref.id);
    return { c: this.client(machine), pane };
  }

  self(): SessionRef | undefined {
    return undefined;
  }

  async createGroup(label: string, _cwd: string): Promise<string> {
    return label;
  }

  /** A new workspace on `spec.machine` (a tab of `spec.group` when given), its shell left as it starts. */
  async create(spec: CreateSpec): Promise<SessionRef> {
    if (!spec.machine) throw new Error("an ovis session needs a machine");
    const c = this.client(spec.machine);
    const body = {
      label: spec.name,
      ...(spec.cwd ? { cwd: spec.cwd } : {}),
      ...(spec.group ? { workspace_id: spec.group } : {}),
    };
    const r = await c.json("POST", spec.group ? "tab/create" : "workspace/create", body);
    const pane = String(r["pane_id"] ?? "");
    if (!pane) throw new Error(`ovis ${spec.machine} did not return a pane id`);
    const group = String(r["workspace_id"] ?? "");
    return { runtime: "ovis", id: `${spec.machine}@${pane}`, ...(group ? { group } : {}) };
  }

  async start(ref: SessionRef, command: string): Promise<void> {
    const { c, pane } = this.at(ref);
    await this.typeLine(c, pane, command);
  }

  async list(filter?: { readonly group?: string }): Promise<readonly SessionInfo[]> {
    const out: SessionInfo[] = [];
    for (const machine of Object.keys(this.machines)) {
      for (const p of await this.client(machine).panes()) {
        if (filter?.group !== undefined && p["workspace_id"] !== filter.group) continue;
        const status = paneStatus(p);
        out.push({
          ref: { runtime: "ovis", id: `${machine}@${String(p["pane_id"])}` },
          status,
          ...(typeof p["agent"] === "string" ? { agent: p["agent"] } : {}),
          ...(typeof p["cwd"] === "string" ? { cwd: p["cwd"] } : {}),
          ...(typeof p["terminal_title_stripped"] === "string" ? { title: p["terminal_title_stripped"] } : {}),
        });
      }
    }
    return out;
  }

  async probe(ref: SessionRef): Promise<Probe> {
    const { c, pane } = this.at(ref);
    const p = (await c.panes()).find((x) => x["pane_id"] === pane);
    if (!p) return { status: "gone", shellInFront: false };
    let status: AgentStatus = paneStatus(p);
    if (status === "working" && (await this.screenIdle(c, pane))) status = "idle";
    const agent = typeof p["agent"] === "string" && p["agent"] ? p["agent"] : undefined;
    const cwd = typeof p["cwd"] === "string" ? p["cwd"] : undefined;
    return {
      status,
      ...(agent !== undefined ? { agent } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
      shellInFront: status === "shell",
    };
  }

  private async screenIdle(c: OvisClient, pane: string): Promise<boolean> {
    try {
      return omoScreenIdle(await this.readPane(c, pane, SCREEN_LINES));
    } catch {
      return false;
    }
  }

  private async readPane(c: OvisClient, pane: string, lines: number): Promise<string> {
    const q = new URLSearchParams({ pane_id: pane, source: "recent", lines: String(lines) });
    const r = await c.json("GET", `pane/read?${q}`);
    return String((r["read"] as Record<string, unknown> | undefined)?.["text"] ?? "");
  }

  read(ref: SessionRef, lines: number): Promise<string> {
    const { c, pane } = this.at(ref);
    return this.readPane(c, pane, lines);
  }

  /**
   * Probe, then one typed line and an Enter. The text is typed as one line whatever the pane runs: a line break typed
   * into a shell would run each line. A failed type may have arrived (`ambiguous`); a failed Enter left typed text
   * (`typed`), which the next flush submits with submitTyped.
   */
  async deliver(ref: SessionRef, text: string, opts: DeliverOptions = {}): Promise<DeliverOutcome> {
    const { when = "idle", force = false } = opts;
    let before: Probe;
    try {
      before = await this.probe(ref);
    } catch (e) {
      process.stderr.write(
        `dori: ovis status of ${ref.id} failed (${e instanceof Error ? e.message : String(e)}); holding delivery\n`,
      );
      return { kind: "not-ready", status: "unknown" };
    }
    if (before.status === "gone" || before.shellInFront) return { kind: "no-agent" };
    if (!force && (before.status === "blocked" || before.status === "error"))
      return { kind: "not-ready", status: before.status };
    if (before.status === "unknown") return { kind: "not-ready", status: "unknown" };
    const ok =
      when === "any" ||
      (when === "idle" && (before.status === "idle" || before.status === "done")) ||
      (when === "working" && before.status === "working");
    if (!ok) return { kind: "not-ready", status: before.status };
    const { c, pane } = this.at(ref);
    const line = text.trim().replace(/\s*\n\s*/g, " / ");
    try {
      await c.json("POST", "pane/input", { pane_id: pane, text: line });
    } catch (e) {
      const detail = e instanceof OvisError ? e.code : "ovis pane/input did not complete";
      return { kind: "ambiguous", detail, failure: e };
    }
    try {
      await this.enter(c, pane);
    } catch (e) {
      return { kind: "typed", into: before.agent !== undefined ? { agent: before.agent } : {}, failure: e };
    }
    return { kind: "delivered" };
  }

  /** Presses Enter for text an earlier delivery typed, only while the same agent is there and can read. */
  async submitTyped(ref: SessionRef, into: AgentIdentity): Promise<SubmitResult> {
    const now = await this.probe(ref);
    if (now.status === "gone" || now.shellInFront) return "changed";
    if (into.agent !== undefined && now.agent !== into.agent) return "changed";
    if (now.status !== "idle" && now.status !== "done") return "wait";
    const { c, pane } = this.at(ref);
    await this.enter(c, pane);
    return "submitted";
  }

  async typeIntoShell(ref: SessionRef, text: string): Promise<boolean> {
    if ((await this.probe(ref)).status !== "shell") return false;
    await this.start(ref, text);
    return true;
  }

  async keys(ref: SessionRef, names: readonly Key[]): Promise<void> {
    const { c, pane } = this.at(ref);
    await c.json("POST", "pane/keys", { pane_id: pane, keys: names.map((k) => OVIS_KEYS[k]) });
  }

  async close(ref: SessionRef, _scope?: CloseScope): Promise<void> {
    const { c, pane } = this.at(ref);
    await c.json("POST", "pane/close", { pane_id: pane });
  }

  /** A text file on that PC (`~` is its home), or null when there is none. */
  async readFile(machine: string, path: string): Promise<string | null> {
    try {
      return await (await this.client(machine).call("GET", `fs/file?${new URLSearchParams({ path })}`)).text();
    } catch (e) {
      if (e instanceof OvisError && e.status === 404) return null;
      throw e;
    }
  }

  private async typeLine(c: OvisClient, pane: string, line: string): Promise<void> {
    await c.json("POST", "pane/input", { pane_id: pane, text: line });
    await this.enter(c, pane);
  }

  /** Waits out the paste, then Enter; only the Enter is retried. */
  private async enter(c: OvisClient, pane: string): Promise<void> {
    await Bun.sleep(this.timing.settleMs);
    for (let attempt = 1; ; attempt++) {
      try {
        await c.json("POST", "pane/keys", { pane_id: pane, keys: ["Enter"] });
        return;
      } catch (err) {
        if (attempt >= ENTER_ATTEMPTS) throw err;
      }
    }
  }
}
