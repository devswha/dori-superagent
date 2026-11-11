import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dutyTick } from "../src/duty.ts";
import { inboxFile, inboxRefs } from "../src/inbox-files.ts";
import { send } from "../src/inbox.ts";
import { done, startLane } from "../src/lanes.ts";
import { parseRemoteReports } from "../src/remote-lanes.ts";
import { loadMachines } from "../src/runtime/ovis/machines.ts";
import { parseRef } from "../src/runtime/types.ts";
import { remoteSetup } from "./fake-ovis.ts";

const REPORTS = "~/.dori-lanes/host-check.md";

describe("lanes on another PC (dori start --machine)", () => {
  test("start opens a workspace there through this PC's Ovis, writes the brief there and starts the PC's agent", async () => {
    const { d, ovis, lead, brief } = remoteSetup();
    const lane = await startLane(d, "host-check", brief, { machine: "pc", cwd: "/home/u" });
    expect(lane.sessionRef).toEqual({ runtime: "ovis", id: "pc@w9:p1", group: "w9" });
    expect(lane.remote).toEqual({ machine: "pc", applied: 0 });
    const create = ovis.calls[0]!;
    expect(create.path).toBe("workspace/create");
    expect(create.body).toEqual({ label: "host-check", cwd: "/home/u" });
    expect(create.headers["x-herdr-machine"]).toBe("1");
    expect(create.headers["origin"]).toBeUndefined();
    const typed = ovis.panes.get("w9:p1")!.typed;
    expect(ovis.panes.get("w9:p1")!.keys).toEqual(typed.map(() => "Enter"));
    for (const line of typed) expect(line.length < 1100 && !line.includes("\n")).toBe(true);
    expect(typed.at(-1)).toEndWith(
      `DORI_LANE=host-check claude 'Read your brief at ~/.dori-lanes/host-check.brief.md and execute it. Your lane key is host-check.'`,
    );
    const chunks = typed.slice(1, -1).map((l) => /^printf %s ([A-Za-z0-9+/=]+) >> /.exec(l)![1]!);
    const sent = Buffer.from(chunks.join(""), "base64").toString();
    expect(sent).toBe(await Bun.file(lane.brief).text());
    expect(sent).toStartWith("Report this PC's hostname.\nThen stop.\n\n## Lane rules");
    expect(sent).toContain(REPORTS);
    expect(lead.received).toEqual(["[START host-check] lane opened in ovis:pc@w9:p1"]);
  });

  test("a pane where no agent comes up is closed and opens no lane; an unknown machine opens nothing", async () => {
    const { d, ovis, brief } = remoteSetup();
    ovis.agentFails = true;
    await expect(startLane(d, "host-check", brief, { machine: "pc" })).rejects.toThrow("no agent came up");
    expect(ovis.calls.at(-1)!.path).toBe("pane/close");
    expect(ovis.panes.size).toBe(0);
    expect(d.store.lane("host-check")).toBeUndefined();
    await expect(startLane(d, "elsewhere", brief, { machine: "other" })).rejects.toThrow("no machine other");
  });

  test("send queues for a working remote lane and types it as one line plus Enter once it is idle", async () => {
    const { d, ovis, brief } = remoteSetup();
    await startLane(d, "host-check", brief, { machine: "pc" });
    const pane = ovis.panes.get("w9:p1")!;
    pane.typed.length = 0;
    pane.keys.length = 0;
    expect(await send(d, "host-check", "also report uptime\nplease", "lead")).toBe("QUEUED");
    expect(pane.typed).toEqual([]);
    pane.status = "idle";
    expect(await dutyTick(d)).toContainEqual({ pane: "ovis:pc@w9:p1", action: "flushed" });
    expect(pane.typed).toEqual(["also report uptime / please"]);
    expect(pane.keys).toEqual(["Enter"]);
  });

  test("the duty loop applies each closed report-file entry once; a READY without evidence goes back to the lane", async () => {
    const { d, ovis, lead, brief } = remoteSetup();
    await startLane(d, "host-check", brief, { machine: "pc" });
    ovis.files.set(REPORTS, "## REPORT\nhostname is pc\n## END\n## READY\nhalf written");
    await dutyTick(d);
    await dutyTick(d);
    expect(lead.received.filter((m) => m.startsWith("[REPORT host-check]"))).toEqual([
      "[REPORT host-check] hostname is pc",
    ]);
    expect(d.store.lane("host-check")!.remote!.applied).toBe(1);

    ovis.files.set(REPORTS, `${ovis.files.get(REPORTS)}\n## END\n`);
    ovis.panes.get("w9:p1")!.status = "idle";
    const events = await dutyTick(d);
    expect(events).toContainEqual(expect.objectContaining({ lane: "host-check", action: "remote-ready-refused" }));
    expect(d.store.lane("host-check")!.status).toBe("working");
    expect(ovis.panes.get("w9:p1")!.typed.at(-1)).toContain("was not accepted");

    ovis.files.set(
      REPORTS,
      `${ovis.files.get(REPORTS)}## READY\nhostname pc, up 3 days\nevidence: file://pc/~/.dori-lanes/host-check.md\n## END\n`,
    );
    expect(await dutyTick(d)).toContainEqual({ lane: "host-check", action: "remote-ready" });
    const lane = d.store.lane("host-check")!;
    expect(lane.status).toBe("ready");
    expect(lane.final!.evidence).toEqual(["file://pc/~/.dori-lanes/host-check.md"]);
    expect(lead.received.at(-1)).toBe(
      "[READY host-check] hostname pc, up 3 days\nevidence: file://pc/~/.dori-lanes/host-check.md",
    );

    await done(d, "host-check");
    expect(ovis.calls.at(-1)!.path).toBe("pane/close");
    expect(d.store.lane("host-check")!.status).toBe("done");
  });

  test("a READY written just before the pane closed is applied, not read as a lost lane; an unreachable PC is a failed read", async () => {
    const { d, ovis, lead, brief } = remoteSetup();
    await startLane(d, "host-check", brief, { machine: "pc" });
    ovis.down = true;
    expect(await dutyTick(d)).toContainEqual(expect.objectContaining({ lane: "host-check", action: "lane-failed" }));
    expect(d.store.lane("host-check")!.status).toBe("working");
    ovis.down = false;
    ovis.panes.delete("w9:p1");
    ovis.files.set(REPORTS, "## READY\ndone\nevidence: https://example.test/x\n## END\n");
    await dutyTick(d);
    expect(d.store.lane("host-check")!.status).toBe("ready");
    expect(lead.received.some((m) => m.startsWith("[LOST"))).toBe(false);
  });
});

describe("remote lane plumbing", () => {
  test("ovis refs parse, and their inbox files name them back", () => {
    const ref = parseRef("ovis:old-desktop@w3KP:pX")!;
    expect(ref).toEqual({ runtime: "ovis", id: "old-desktop@w3KP:pX" });
    expect(parseRef("ovis:no-pane")).toBeUndefined();
    const root = mkdtempSync(join(tmpdir(), "dori-test-"));
    const file = inboxFile(root, ref);
    expect(file).toEndWith("ovis--old-desktop%40w3KP%3ApX.jsonl");
    mkdirSync(join(root, "inbox"));
    writeFileSync(file, "");
    writeFileSync(inboxFile(root, { runtime: "hc", id: "t7" }), "");
    expect(inboxRefs(root)).toContainEqual(ref);
    expect(inboxRefs(root)).toContainEqual({ runtime: "hc", id: "t7" });
  });

  test("only an entry closed by ## END is read, and a heading inside an open entry is its text", () => {
    expect(
      parseRemoteReports(
        "## REPORT waiting\nCI\n## END\n## READY\nok\n## REPORT\nevidence: a\n## END\n## REPORT\nopen",
      ),
    ).toEqual([
      { kind: "report", status: "waiting", text: "CI" },
      { kind: "ready", text: "ok\n## REPORT", evidence: ["a"] },
    ]);
  });

  test("machines.json: this PC's own loopback Ovis needs no credential, any other one does", () => {
    const root = mkdtempSync(join(tmpdir(), "dori-test-"));
    const write = (v: unknown) => writeFileSync(join(root, "machines.json"), JSON.stringify(v), { mode: 0o600 });
    write({ "old-desktop": { url: "http://127.0.0.1:7317/", machine: "96e013a1-a364" } });
    expect(loadMachines(root)).toEqual({ "old-desktop": { url: "http://127.0.0.1:7317", machine: "96e013a1-a364" } });
    write({ lab: { url: "http://100.64.0.2:7317" } });
    expect(() => loadMachines(root)).toThrow("needs a token");
  });
});
