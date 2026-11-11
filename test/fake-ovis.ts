// A stand-in for an Ovis that holds one PC, `pc`: its panes, its files, and every request it got.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Deps } from "../src/harness.ts";
import { Runtimes } from "../src/runtime/registry.ts";
import type { Fetch } from "../src/runtime/ovis/client.ts";
import { OvisRuntime } from "../src/runtime/ovis/index.ts";
import { World, href } from "./fake.ts";

type RemotePane = {
  status: "shell" | "idle" | "working" | "done";
  typed: string[];
  keys: string[];
  label: string;
  cwd?: string;
};
export type OvisCall = {
  method: string;
  path: string;
  headers: Record<string, string>;
  body?: Record<string, unknown>;
};

export class FakeOvis {
  panes = new Map<string, RemotePane>();
  files = new Map<string, string>();
  calls: OvisCall[] = [];
  /** set: the command typed into a new pane brings up no agent */
  agentFails = false;
  /** set: the PC cannot be reached */
  down = false;
  private next = 0;

  fetch: Fetch = async (url, init) => {
    if (this.down) throw new TypeError("fetch failed: connection refused");
    const u = new URL(url);
    const path = u.pathname.replace(/^\/api\/machines\/pc-id\//, "");
    const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
    this.calls.push({
      method: String(init.method),
      path,
      headers: { ...(init.headers as Record<string, string>) },
      ...(body ? { body } : {}),
    });
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
    if (path === "workspace/create") {
      const id = `w9:p${++this.next}`;
      this.panes.set(id, {
        status: "shell",
        typed: [],
        keys: [],
        label: String(body?.["label"]),
        ...(body?.["cwd"] ? { cwd: String(body["cwd"]) } : {}),
      });
      return json({ workspace_id: "w9", pane_id: id });
    }
    if (path === "session") {
      const panes = [...this.panes].map(([pane_id, p]) => ({
        pane_id,
        ...(p.status === "shell" ? {} : { agent: "claude" }),
        agent_status: p.status === "shell" ? "unknown" : p.status,
      }));
      return json({ snapshot: { panes } });
    }
    if (path === "fs/file") {
      const file = this.files.get(u.searchParams.get("path") ?? "");
      return file === undefined ? json({ error: { code: "not_found", message: "no file" } }, 404) : new Response(file);
    }
    const id = String(body?.["pane_id"] ?? u.searchParams.get("pane_id"));
    const pane = this.panes.get(id);
    if (!pane) return json({ error: { code: "pane_not_found", message: id } }, 404);
    if (path === "pane/input") {
      pane.typed.push(String(body?.["text"]));
      return json({ ok: true });
    }
    if (path === "pane/keys") {
      pane.keys.push(((body?.["keys"] ?? []) as string[]).join(" "));
      const last = pane.typed.at(-1) ?? "";
      const emptied = /: > "\$HOME\/\.dori-lanes\/([a-z0-9-]+)\.md"/.exec(last);
      if (emptied) this.files.set(`~/.dori-lanes/${emptied[1]}.md`, "");
      if (pane.status === "shell" && !this.agentFails && last.includes("Read your brief")) pane.status = "working";
      return json({ ok: true });
    }
    if (path === "pane/read") return json({ read: { text: "" } });
    if (path === "pane/close") {
      this.panes.delete(id);
      return json({ ok: true });
    }
    return json({ error: { code: "not_found", message: path } }, 404);
  };
}

/** A herdr World with a lead pane, plus the fake Ovis behind machine `pc` (this PC's Ovis, holding `pc-id` through the relay). */
export function remoteSetup() {
  const w = new World();
  const base = w.deps();
  const ovis = new FakeOvis();
  const machines = { pc: { url: "http://127.0.0.1:7317", machine: "pc-id", agent: "claude" } };
  const rt = new OvisRuntime(machines, ovis.fetch, { agentTimeoutMs: 50, agentEveryMs: 5, settleMs: 0 });
  const d: Deps = {
    ...base,
    runtimes: new Runtimes("herdr", (k) => (k === "ovis" ? rt : base.runtimes.for({ runtime: k, id: "" }))),
  };
  const lead = w.addPane("w1:p1", "idle");
  d.store.setRole("lead", href("w1:p1"));
  const brief = join(d.store.root, "brief.md");
  writeFileSync(brief, "Report this PC's hostname.\nThen stop.");
  return { w, d, ovis, lead, brief };
}
