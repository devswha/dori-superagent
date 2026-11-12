import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.ts";
import { up } from "../src/cli-up.ts";
import { startLane } from "../src/lanes.ts";
import { migrate } from "../src/migrate.ts";
import { FakeHc, terminal } from "./fake-hc.ts";
import { World } from "./fake.ts";
import { captureIo } from "./inbox-setup.ts";
import { migrateWorld } from "./migrate-setup.ts";

const REPO = { repo_key: "/r/ovis/.git", repo_name: "ovis", repo_root: "/r/ovis" };
const worktreeOf = (checkout: string, repo = REPO, extra = {}) =>
  JSON.stringify({ ...repo, checkout_path: checkout, is_linked_worktree: true, ...extra });
/** A lead terminal Ovis placed in its workspace "ovis", the repository's own checkout. */
const PLACED = {
  "herdr.space": "ovis-space-lead",
  "herdr.tab": "ovis-tab-lead",
  "herdr.seen": "12",
  "ovis.workspace": "ovis",
  "ovis.worktree": JSON.stringify({ ...REPO, checkout_path: "/r/ovis", is_linked_worktree: false, git_id: "1:2:3" }),
};
const ID = expect.stringMatching(/^ovis-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const DORI = ["dori.group=g1", "dori.role=lane", "dori.name=fix-login", "dori.lane=fix-login"];

const labelsOf = (argv: readonly string[]): string[] =>
  argv.flatMap((a, i) => (a === "--label" ? [argv[i + 1] ?? ""] : []));
const asMap = (labels: readonly string[]) =>
  Object.fromEntries(labels.map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));

/** An hc home whose lead is hc terminal t1 with `labels`; config.json holds `config` when given. */
function hcHome(labels: Record<string, string>, config?: object) {
  const w = new World();
  const d = w.deps({ runtime: "hc" });
  w.hc = new FakeHc({ t1: terminal({ labels }) });
  d.store.setRole("lead", { runtime: "hc", id: "t1" });
  if (config !== undefined) writeFileSync(join(d.store.root, "config.json"), JSON.stringify(config));
  const brief = join(d.store.root, "brief.md");
  writeFileSync(brief, "Fix the flaky login test.");
  const runs = () => w.hc.calls.filter((c) => c[0] === "run").map(labelsOf);
  // start refuses a --cwd that is not a directory, so the default lane checkout is a real one.
  const cwd = join(d.store.root, "w");
  mkdirSync(cwd);
  const lane = (key: string, dir = cwd) => startLane(d, key, brief, { group: "g1", cwd: dir });
  return { w, d, runs, lane, cwd };
}

describe("new hc sessions get an Ovis workspace of their own", () => {
  test("a lane: own space and tab, named after it, nested under the lead's repository; dori.* unchanged", async () => {
    const { runs, lane, cwd } = hcHome(PLACED);
    await lane("fix-login");
    await lane("other");
    const [first, second] = runs();
    expect(first?.slice(0, 4)).toEqual(DORI);
    expect(asMap(first?.slice(4) ?? [])).toEqual({
      "herdr.space": ID,
      "herdr.tab": ID,
      "ovis.workspace": "fix-login",
      "ovis.worktree": worktreeOf(cwd),
      "herdr.seen": "0",
    });
    const spaces = [first, second].map((l) => asMap(l ?? [])["herdr.space"]);
    expect(new Set([...spaces, "ovis-space-lead"]).size).toBe(3);
  });

  test("git_id only for a linked checkout of the lead's repository, as Ovis computes it", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "dori-place-")));
    const git = (...argv: string[]) => Bun.spawnSync(["git", "-C", dir, ...argv], { stderr: "pipe" });
    git("init", "-q", "repo");
    git("-C", "repo", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x");
    git("-C", "repo", "worktree", "add", "-q", join(dir, "linked"));
    const repo = { repo_key: join(dir, "repo", ".git"), repo_name: "repo", repo_root: join(dir, "repo") };
    const { runs, lane } = hcHome({ ...PLACED, "ovis.worktree": worktreeOf(join(dir, "repo"), repo) });
    await lane("linked", join(dir, "linked"));
    await lane("root", join(dir, "repo"));
    const s = statSync(join(dir, "repo", ".git", "worktrees", "linked"));
    const [linked, root] = runs().map((l) => asMap(l)["ovis.worktree"]);
    expect(linked).toBe(worktreeOf(join(dir, "linked"), repo, { git_id: `${s.dev}:${s.ino}:${s.birthtimeMs}` }));
    expect(root).toBe(worktreeOf(join(dir, "repo"), repo));
  });

  test("a lead with a space but no ovis.worktree: a plain workspace of its own", async () => {
    const { runs, lane } = hcHome({ "herdr.space": "ovis-space-lead" });
    await lane("fix-login");
    expect(asMap(runs()[0]?.slice(4) ?? [])).toEqual({
      "herdr.space": ID,
      "herdr.tab": ID,
      "ovis.workspace": "fix-login",
      "herdr.seen": "0",
    });
  });

  test('a lead with no herdr.space, or "place": false: the run argv is exactly today\'s', async () => {
    for (const [labels, config] of [
      [{ "ovis.workspace": "ovis" }, undefined],
      [PLACED, { place: false }],
    ] as const) {
      const { runs, lane } = hcHome(labels, config);
      await lane("fix-login");
      expect(runs()).toEqual([DORI]);
    }
  });

  test("a place value that is not a boolean is refused", async () => {
    const { lane } = hcHome(PLACED, { place: "no" });
    await expect(lane("fix-login")).rejects.toThrow(/"place"/);
  });

  test("dori up: lead and duty get workspaces of their own, both loops one dori-tools workspace", async () => {
    const { d, runs } = hcHome(PLACED);
    const saved = process.env["HC_TERMINAL_ID"];
    process.env["HC_TERMINAL_ID"] = "t1";
    try {
      await captureIo(async () => {
        await up(d, "/w");
        return 0;
      });
    } finally {
      if (saved === undefined) delete process.env["HC_TERMINAL_ID"];
      else process.env["HC_TERMINAL_ID"] = saved;
    }
    const [lead, duty, loop, hourly] = runs().map(asMap);
    expect([lead, duty].map((l) => l?.["ovis.workspace"])).toEqual(["dori", "duty"]);
    expect(lead?.["herdr.space"]).not.toBe(duty?.["herdr.space"]);
    expect(loop).toMatchObject({ "ovis.workspace": "dori-tools", "ovis.tab": "duty-loop" });
    expect(hourly).toMatchObject({ "ovis.workspace": "dori-tools", "ovis.tab": "hourly-loop" });
    expect(hourly?.["herdr.space"]).toBe(loop?.["herdr.space"] ?? "");
    expect(loop?.["ovis.worktree"]).toBe(worktreeOf(d.store.root));
  });

  test("dori migrate --to hc places the replacement", async () => {
    const m = migrateWorld();
    m.w.hc = new FakeHc({ t9: terminal({ labels: PLACED }) });
    m.d.store.setRole("lead", { runtime: "hc", id: "t9" });
    expect(await migrate(m.d, { lane: "k" }, m.opts())).toBe(0);
    const run = asMap(labelsOf(m.w.hc.calls.find((c) => c[0] === "run") ?? []));
    expect(run).toMatchObject({ "ovis.workspace": "k", "ovis.worktree": worktreeOf("/w") });
  });
});

describe("dori place", () => {
  test("places what has no space the way a new session would, skips the rest, and can run again", async () => {
    const { w, d, lane } = hcHome(PLACED, { place: false });
    await lane("fix-login");
    const tool = { ...PLACED, "herdr.space": "ovis-tools", "ovis.workspace": "dori-tools", "ovis.tab": "mp-flush" };
    w.hc.terminals.set("t7", terminal({ labels: { ...PLACED, "herdr.space": "ovis-duty" } }));
    w.hc.terminals.set("t8", terminal({ labels: { "dori.role": "duty-loop" } }));
    w.hc.terminals.set("t9", terminal({ labels: tool }));
    d.store.setRole("duty", { runtime: "hc", id: "t7" });
    d.store.setRole("duty-loop", { runtime: "hc", id: "t8" });
    writeFileSync(join(d.store.root, "config.json"), "{}");
    const first = await captureIo(() => main(["place"], d));
    expect(first.code).toBe(0);
    expect(first.out.split("\n")).toEqual([
      "SKIP duty hc:t7 already placed",
      "PLACED duty-loop hc:t8",
      "PLACED fix-login hc:t2",
    ]);
    expect(w.hc.terminals.get("t8")?.labels).toEqual({
      "dori.role": "duty-loop",
      "herdr.space": "ovis-tools",
      "herdr.tab": ID,
      "ovis.workspace": "dori-tools",
      "ovis.tab": "duty-loop",
      "ovis.worktree": worktreeOf(d.store.root),
    });
    expect(w.hc.terminals.get("t2")?.labels).toMatchObject({ "ovis.workspace": "fix-login", "herdr.tab": ID });
    expect(w.hc.terminals.get("t1")?.labels).toEqual(PLACED);
    const before = w.hc.calls.length;
    const again = await captureIo(() => main(["place"], d));
    expect(again.out.split("\n").every((l) => l.startsWith("SKIP "))).toBe(true);
    expect(w.hc.calls.slice(before).some((c) => c[0] === "label")).toBe(false);
  });

  test("a lead with no place: nothing is labelled", async () => {
    const { w, d, lane } = hcHome({});
    await lane("fix-login");
    const { code, out } = await captureIo(() => main(["place"], d));
    expect(code).toBe(1);
    expect(out).toStartWith("PLACE_NONE");
    expect(w.hc.calls.some((c) => c[0] === "label")).toBe(false);
  });
});
