import { describe, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dutyTick } from "../src/duty.ts";
import { send } from "../src/inbox.ts";
import { href } from "./fake.ts";
import { setup } from "./harness-setup.ts";

describe("lead-quiet", () => {
  test("while $DORI_HOME/lead-quiet exists the idle lead's messages stay queued; removing it delivers them", async () => {
    const { w, d, lead } = setup();
    const quiet = join(d.store.root, "lead-quiet");
    writeFileSync(quiet, "");
    expect(await send(d, "lead", "a lane report", "a-lane")).toBe("QUEUED");
    expect(await dutyTick(d)).not.toContainEqual({ pane: "w1:p1", action: "flushed" });
    expect(lead.received).toEqual([]);
    expect(d.store.queued(href("w1:p1")).map((m) => m.text)).toEqual(["a lane report"]);

    const other = w.addPane("w1:p9", "idle");
    expect(await send(d, "w1:p9", "not the lead", "duty")).toBe("DELIVERED");
    expect(other.received).toEqual(["not the lead"]);

    rmSync(quiet);
    expect(await dutyTick(d)).toContainEqual({ pane: "w1:p1", action: "flushed" });
    expect(lead.received).toEqual(["a lane report"]);
    expect(d.store.queued(href("w1:p1"))).toEqual([]);
  });
});
