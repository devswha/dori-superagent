import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.ts";
import { report, startLane } from "../src/lanes.ts";
import { remoteSetup } from "./fake-ovis.ts";
import { setup } from "./harness-setup.ts";

const BUNDLE = "## PRs: bundle by area\n- Small changes to the same area go into ONE pull request.";
const POOL = "- Heavy runs go to the VM pool.";

type Pr = { number: number; title: string; headRefName: string; files: string[] };
const prsJson = (prs: Pr[], more = false): string => {
  const page = <T>(nodes: T[], hasNextPage = false) => ({ nodes, pageInfo: { hasNextPage } });
  const nodes = prs.map((p) => ({ ...p, files: page(p.files.map((path) => ({ path }))) }));
  return JSON.stringify({ data: { repository: { pullRequests: page(nodes, more) } } });
};

function world(prs: Pr[] = [], s: ReturnType<typeof setup> = setup()) {
  const src = join(s.d.store.root, "briefs-src");
  mkdirSync(src);
  writeFileSync(join(src, "_pr-bundle-rule.md"), `${BUNDLE}\n`);
  writeFileSync(join(src, "_heavy-pool.md"), `${POOL}\n`);
  writeFileSync(join(src, "notes.md"), "not a snippet");
  writeFileSync(join(src, "hot-files.txt"), "src/lib/settings.ts\n# comment\nDESIGN.md\n");
  s.w.reviewer = (argv) =>
    argv.join(" ").endsWith("remote get-url origin")
      ? { code: 0, stdout: "https://github.com/devswha/ovis.git\n" }
      : { code: 1, stdout: "" };
  s.w.gh = () => ({ code: 0, stdout: prsJson(prs) });
  const briefFile = (name: string, text: string): string => {
    const file = join(s.d.store.root, `${name}.md`);
    writeFileSync(file, text);
    return file;
  };
  const graphqlCalls = () => s.w.calls.filter((c) => c.cmd === "gh" && c.argv[1] === "graphql");
  return { ...s, briefFile, graphqlCalls };
}

async function start(d: ReturnType<typeof setup>["d"], argv: string[]): Promise<{ out: string[]; code: number }> {
  const out: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => {
    out.push(a.join(" "));
  };
  try {
    // start refuses a --cwd that is not a directory; the origin lookup is faked, so any real one will do.
    return { out, code: await main(["start", ...argv, "--workspace", "w1", "--cwd", d.store.root], d) };
  } finally {
    console.log = log;
  }
}

describe("dori start: standing rules", () => {
  test("appends every _*.md snippet once under one heading, before the lane rules", async () => {
    const { d, brief } = world();
    await start(d, ["plain", "--brief", brief, "--area", "src/x.ts"]);
    const text = readFileSync(d.store.briefPath("plain"), "utf8");
    expect(text).toStartWith(
      `Fix the flaky login test.\n\n## Standing rules (added by dori start)\n\n${POOL}\n\n${BUNDLE}`,
    );
    expect(text.indexOf(BUNDLE)).toBeLessThan(text.indexOf("Lane rules"));
    expect(text).not.toContain("not a snippet");
  });

  test("skips a snippet whose first line the brief already has, and --no-snippets skips them all", async () => {
    const { d, briefFile } = world();
    await start(d, ["has-rule", "--brief", briefFile("has-rule", `Do it.\n\n${BUNDLE}`), "--area", "a"]);
    const text = readFileSync(d.store.briefPath("has-rule"), "utf8");
    expect(text.split("## PRs: bundle by area").length).toBe(2);
    expect(text).toContain(POOL);
    await start(d, ["bare", "--brief", briefFile("bare", "Do it."), "--area", "a", "--no-snippets"]);
    expect(readFileSync(d.store.briefPath("bare"), "utf8")).not.toContain("Standing rules");
  });
});

describe("dori start: overlap check", () => {
  test("--area matching an open PR's files refuses, names the lane, and opens nothing", async () => {
    const { w, d, brief, briefFile, graphqlCalls } = world([
      { number: 41, title: "fix(docs): typo", headRefName: "fix/typo", files: ["README.md"] },
      { number: 42, title: "feat(settings): copy", headRefName: "feat/x", files: ["src/lib/i18n/settings.ko.ts"] },
    ]);
    await startLane(d, "settings-copy", briefFile("owner", "Polish copy."), { group: "w1" });
    await report(d, "settings-copy", "PR https://github.com/devswha/ovis/pull/42 opened");
    const panes = w.panes.size;
    await expect(start(d, ["new-work", "--brief", brief, "--area", "src/lib/i18n/*.ts"])).rejects.toThrow(
      "OVERLAP: #42 feat(settings): copy (lane settings-copy)\nREFUSED: route this work to the lane above, or pass --force (checked src/lib/i18n/*.ts against devswha/ovis)",
    );
    expect(d.store.lane("new-work")).toBeUndefined();
    expect(w.panes.size).toBe(panes);
    expect(graphqlCalls().length).toBe(1);
    expect(graphqlCalls()[0]!.argv).toContain("owner=devswha");
  });

  test("--force prints the overlap and starts; an open PR with no lane says so", async () => {
    const { d, brief } = world([{ number: 7, title: "wip", headRefName: "wip", files: ["src/lib/settings.ts"] }]);
    const { out, code } = await start(d, ["forced", "--brief", brief, "--area", "src/lib", "--force"]);
    expect(code).toBe(0);
    expect(out.slice(0, 2)).toEqual([
      "OVERLAP: #7 wip (lane none)",
      "FORCED: starting despite the overlap (checked src/lib against devswha/ovis)",
    ]);
    expect(d.store.lane("forced")!.status).toBe("working");
  });

  test("a hot file the brief names is checked without --area, against working lanes' briefs too", async () => {
    const { d, briefFile, graphqlCalls } = world();
    await startLane(d, "design-lane", briefFile("design", "Update DESIGN.md tokens."), { group: "w1" });
    const { out } = await start(d, ["hot", "--brief", briefFile("hot", "Rename the key in src/lib/settings.ts.")]);
    expect(out[0]).toStartWith("NOTE: --area <path or glob>[,...] is recommended");
    expect(out[1]).toBe("NO OVERLAP: checked src/lib/settings.ts against devswha/ovis");
    expect(graphqlCalls().length).toBe(1);
    const otherBrief = briefFile("hot2", "Restyle per DESIGN.md.");
    await expect(start(d, ["hot2", "--brief", otherBrief])).rejects.toThrow(
      "OVERLAP: lane design-lane (brief names DESIGN.md)",
    );
  });

  test("no --area and no hot file: only the reminder, no PR lookup", async () => {
    const { d, brief, graphqlCalls } = world();
    const { out } = await start(d, ["calm", "--brief", brief]);
    expect(out[0]).toStartWith("NOTE: --area <path or glob>[,...] is recommended");
    expect(out[1]).toStartWith("STARTED calm");
    expect(graphqlCalls()).toEqual([]);
  });

  test("a failed PR listing is printed, not fatal, and lanes are still checked", async () => {
    const { w, d, brief } = world();
    w.gh = () => ({ code: 1, stdout: "" });
    const { out } = await start(d, ["offline", "--brief", brief, "--area", "src/x.ts"]);
    expect(out[0]).toBe("NOTE: open PRs not checked: gh exited 1");
    expect(out[1]).toBe("NO OVERLAP: checked src/x.ts against devswha/ovis");
    w.gh = () => ({ code: 0, stdout: "<html>rate limited</html>" });
    const garbled = await start(d, ["garbled", "--brief", brief, "--area", "src/x.ts"]);
    expect(garbled.out[0]).toStartWith("NOTE: open PRs not checked: unreadable answer from gh:");
    w.gh = () => ({ code: 0, stdout: prsJson([], true) });
    const cut = await start(d, ["cut", "--brief", brief, "--area", "src/x.ts"]);
    expect(cut.out[0]).toStartWith("NOTE: open PRs checked only in part");
  });

  test("a PR's lane is a whole branch segment or a link to this repo's PR, never a substring or another repo", async () => {
    const pr = (number: number, headRefName: string) => ({ number, title: `t${number}`, headRefName, files: ["a.ts"] });
    const { d, briefFile } = world([pr(1, "fix/build-ui"), pr(2, "feat/ui"), pr(3, "x")]);
    await startLane(d, "ui", briefFile("ui", "Polish."), { group: "w1" });
    await startLane(d, "linker", briefFile("linker", "Other repo."), { group: "w1" });
    await report(d, "linker", "see https://github.com/someone/else/pull/3");
    const { out } = await start(d, ["new", "--brief", briefFile("new", "x"), "--area", "a.ts", "--force"]);
    expect(out.slice(0, 3)).toEqual([
      "OVERLAP: #1 t1 (lane none)",
      "OVERLAP: #2 t2 (lane ui)",
      "OVERLAP: #3 t3 (lane none)",
    ]);
  });

  test("a lane's added rules never count as its brief, and a taken key is refused before any lookup", async () => {
    const { d, brief, briefFile, graphqlCalls } = world();
    writeFileSync(join(d.store.root, "briefs-src", "_design.md"), "- Follow DESIGN.md.\n");
    await start(d, ["copy", "--brief", briefFile("copy", "Polish copy."), "--area", "src/x.ts"]);
    expect(readFileSync(d.store.briefPath("copy"), "utf8")).toContain("Follow DESIGN.md");
    const { out } = await start(d, ["design", "--brief", brief, "--area", "DESIGN.md"]);
    expect(out[0]).toBe("NO OVERLAP: checked DESIGN.md against devswha/ovis");
    const before = graphqlCalls().length;
    await expect(start(d, ["copy", "--brief", brief, "--area", "DESIGN.md"])).rejects.toThrow(
      "lane copy is already open",
    );
    expect(graphqlCalls().length).toBe(before);
  });

  test("a --machine lane checks lanes only, never this PC's checkout, and gets the standing rules there too", async () => {
    const { w, d, brief } = world([], remoteSetup());
    const { out } = await start(d, ["far", "--brief", brief, "--machine", "pc", "--area", "src/x.ts"]);
    expect(out.slice(0, 2)).toEqual([
      "NOTE: open PRs not checked: a --machine lane's --cwd is a path on that PC",
      "NO OVERLAP: checked src/x.ts",
    ]);
    expect(w.calls.filter((c) => c.cmd === "gh" || c.cmd === "git")).toEqual([]);
    expect(readFileSync(d.store.briefPath("far"), "utf8")).toContain(
      `## Standing rules (added by dori start)\n\n${POOL}`,
    );
  });
});
