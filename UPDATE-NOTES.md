# Updated Dori build for this PC (local/updated-2026-11-09)

Worktree: `/home/devswha/.herdr/worktrees/dori-updated`, branch `local/updated-2026-11-09`, based on origin/main 8beff59
(2026-11-09). Nothing is pushed. Live lanes have not been switched.

## What is on the branch

- Upstream main as is (52 commits past our 11-04 base).
- **lead-quiet**, the same behaviour as the uncommitted edit in `dori-remote-lanes/src/harness.ts`. While
  `$DORI_HOME/lead-quiet` exists, messages to the lead stay queued in its inbox and are not delivered. Delete the file and
  the next flush (duty tick, or any send to the lead) delivers them as one batch. Other sessions are unaffected. Code:
  `leadQuiet()` in `src/inbox.ts`, checked in `flushInbox`. Upstream moved delivery out of harness.ts, and that function
  is where every delivery to the lead now passes. Test: `test/lead-quiet.test.ts`, which fails on plain main.
- **Remote lanes were not ported.** Upstream's records now carry a `SessionRef` whose runtime is a closed `herdr | hc`
  union, and selection, ref parsing, inbox file names, migrate and the store are all keyed on it. A `<machine>@<pane>`
  lane would need a third runtime kind ("ovis") built through all of those, plus ovis.ts (240 lines) split under the
  new 250-line rule. That is a new feature, not a port. What is lost:
  - `dori start --machine NAME` and `$DORI_HOME/machines.json` (the file stays, unused);
  - the duty loop pulling remote lanes' report files (`applyRemoteReports`), and remote nudges;
  - the per-machine agent command, and the prompts `lane-footer-remote.md` and `nudge-remote.md`;
  - reaching a `old-desktop@wX:pY` pane with send, done or duty.

  No remote lane is open. The 23 done `old-desktop@...` records still list in `dori status`, as herdr refs with that id.
  That's harmless while they stay done; just don't `send` to one. Upstream hc already mirrors other machines' terminals
  as `machine/t7`, so if we move to hc some day, that is the natural road back to remote lanes.
  `ovis-old-desktop-tunnel.service` existed only for remote lanes and can stay or go.

## Upstream changes that affect us

**Runtime selection (the dangerous one).** Upstream picks the runtime for NEW sessions in this order: `DORI_RUNTIME`,
`runtime` in `$DORI_HOME/config.json`, `HC_TERMINAL_ID`, `HERDR_PANE_ID`, then PATH. On PATH, hc wins whenever it's
installed, and this PC has hc. Inside a herdr pane `HERDR_PANE_ID` keeps it on herdr, but anything run from outside a pane
(cron, ssh, a service) would open lanes on hc. Write the config line below. Checked on a store copy: with
`{"runtime":"herdr"}` status prints `RUNTIME herdr (from config)`, and without it `RUNTIME hc (from detect:path)`.
Existing sessions always stay on the runtime that opened them, whatever is selected.

**Store format** (both ways compatible for herdr):
- Lanes gain `sessionRef` (`{runtime, id, container}`). Records without it are read as herdr (verified: all 9 open
  lanes in the live store have none and list as `herdr <pane>`). `paneId` and `tabId` are still written beside it, so
  the old binary reads new records.
- `roles.json`: same values for herdr (bare `w98:p1`). hc refs are `hc:t7`. `dori up` now also registers `duty-loop`
  and `hourly-loop`. Role names are reserved as lane keys.
- Inbox: same file names for herdr (`w98_p1.jsonl`), hc as `hc--t7.jsonl`. New: `<inbox>.lock` files (one flush per
  session across processes), `.forward` markers (from `dori migrate`), and an `attempt` field on queued messages that
  may have been typed already (`typed`, which only waits for its Enter) or held (`ambiguous`, never resent automatically).
- `config.json` also takes `hooks` (`onReady`, `onReport`, `onLost`, `reviewCommand`, argv arrays). A malformed value
  is an error, not ignored.

**CLI:**
- `dori role <lead|duty> [REF]`, where REF is `w1:p3`, `herdr:w1:p3` or `hc:t7`.
- `dori start`: `--machine` is gone; `--workspace` still works.
- New: `dori send ... --to-shell` (operator only, into a pane with no agent); `dori inbox list|ack|resend <target>` for
  held messages; `dori migrate [--to hc|herdr] (--lane K | --role R | --all) [--dry-run]`.
- `send`, `report` and `ready` print `HELD <target>` and exit 3 when a delivery may or may not have landed. Don't
  resend: check the pane, then `dori inbox ack` or `dori inbox resend`. The lead gets a one-time
  `[DELIVERY-AMBIGUOUS <pane>]` notice for those.
- Flag parsing: every non-boolean flag takes the next argument verbatim, even one starting with `--`.
- `dori status` starts with a `RUNTIME <kind> (from <source>)` line and has a runtime column.
- `send` has no `--dry-run`.

**Duty and loop:** `dori duty` holds a single-instance lock (`$DORI_HOME/duty/lock`), and `dori loop` likewise
(`loop/lock`). `--interval` is validated (duty: 0.001 s or more). Duty never types into a pane with a bare shell in
front (`inbox-held`), skips lanes in the middle of a migrate, and on herdr reads the screen when omo says `working`
(an omo with live monitors between turns counts as idle). Nudge, escalate and lost logic is unchanged.

**Prompts:** `prompts/lead.md`, `duty.md`, `lane-footer.md` and `nudge.md` have no upstream change since our base. New:
`DORI_PROMPTS_DIR` overrides the prompts directory. `dori up` renders `lead.md` and `duty.md` into
`$DORI_HOME/prompts/` as before. Note that `~/workspace/dori-superagent` has uncommitted edits to `prompts/lead.md` and
`prompts/review.md`, which are not on this branch.

**Tooling:** upstream pins Bun 1.4.4 (`packageManager`, `engines >=1.4.4`), adds biome, knip, strict tsc and the
250-line check. The licence changed from MIT to SUL-1.0. Nothing needed 1.4.4 here (results below).

## Verification (2026-11-09, Bun 1.4.3)

- `bun run test`: 409 pass, 0 fail (45 files; this includes the herdr and hc e2e tests on isolated sessions).
- `bun run test:skill`: 327 pass, 0 fail (46 files).
- `bun run typecheck`, `bun run check` (8 warnings, the same 8 as plain main), `bun run lint:loc` (LOC_OK 200) and
  `bun run knip` are all clean.
- Against a `cp -a` copy of `/home/devswha/.dori-sa`, with `DORI_HOME=<copy> DORI_RUNTIME=herdr DORI_TELEMETRY=0`:
  - `status` listed all 9 non-done lanes (external-prs, followups-1108, ios-release, merge-pass, ovis-core,
    relay-finish, release-050-prep, salad-qa-swarm, ui-proposals-34) with status and pane, all as `herdr`, none with a
    stored `sessionRef`.
  - `send lead`: the copy has `lead-quiet`, so the result was `QUEUED lead` with no herdr call at all.
  - `send wA4:p2` and `send merge-pass`: resolved to herdr pane wA4:p2. A logging `herdr` shim, first on PATH for those
    commands only, passed the read-only calls (`pane get`, `pane read`, `pane process-info`) through to the real herdr
    and faked the write. The write was `agent prompt wA4:p2 <batch>` with the 3 queued messages plus the new one, and
    the copy's inbox drained to 0. Nothing was typed into any live pane, and the live inbox still holds its 3.
  - The copy was deleted afterwards.

## Switch steps (for the lead)

1. Check that no old duty or hourly loop is running: `pgrep -af "cli.ts (duty|loop)"`. None was at the time of writing.
   Stop any that is (Ctrl-C in its pane).
2. Pin herdr so hc is never chosen:
   `echo '{"runtime":"herdr"}' > /home/devswha/.dori-sa/config.json`
   The old binary never reads config.json, so this is safe to do first.
3. Confirm:
   `DORI_TELEMETRY=0 DORI_HOME=/home/devswha/.dori-sa bun /home/devswha/.herdr/worktrees/dori-updated/src/cli.ts status | head -1`
   should print `RUNTIME herdr (from config)`.
4. Use the new path for every dori command from now on:
   `DORI_CMD="DORI_TELEMETRY=0 DORI_HOME=/home/devswha/.dori-sa bun /home/devswha/.herdr/worktrees/dori-updated/src/cli.ts"`.
   Update `SRC` in `~/.dori-sa/start.sh`, and the dori path inside `~/.dori-sa/prompts/lead.md` and `duty.md`. Those
   two still point at `~/workspace/dori-superagent`, which is already plain upstream main without lead-quiet. Restart
   any duty or hourly loop with the new path.
5. Leave `dori-remote-lanes` and `~/workspace/dori-superagent` where they are until the open lanes are done. Their
   briefs call those paths for `report` and `ready` (relay-finish and ui-proposals-34 only the remote-lanes one). Both
   binaries read and write the same records. One caveat: the old binary takes no inbox lock, so an old `report` racing
   a new duty flush of the same pane could deliver twice. While `lead-quiet` exists, neither one delivers to the lead.
   Lanes started after the switch get the new path in their footer.
6. Check after the switch: `... status`, `... inbox list lead`.

## Rollback

Point `DORI_CMD`, `start.sh` and the two rendered prompts back at the previous path, then restart any loop you
restarted. The old copy is untouched at `/home/devswha/.herdr/worktrees/dori-remote-lanes` (090a6d8 plus the
lead-quiet edit). Records the new binary wrote still carry `paneId` and `tabId`, so the old one reads them, and it
ignores `sessionRef`, `config.json` and `.lock` files. Before you roll back, run `... inbox list` on the new binary for
any `held` or `typed` entries: the old binary doesn't know the `attempt` field and would deliver them again. Ack or
remove them first. `config.json` can stay. The branch and worktree can be deleted later with
`git -C ~/workspace/dori-superagent worktree remove ~/.herdr/worktrees/dori-updated && git -C ~/workspace/dori-superagent branch -D local/updated-2026-11-09`.

## dori start: standing rules and the overlap check (2026-12-02, for the lead)

```
dori start <key> --brief FILE --cwd ~/workspace/ovis --area 'src/lib/settings.ts,src/lib/i18n/*' [--force] [--no-snippets]
```

- Every `$DORI_HOME/briefs-src/_*.md` (today `_heavy-pool.md`, `_pr-bundle-rule.md`) is appended to the lane's copied
  brief under `## Standing rules (added by dori start)`, unless the brief already has that snippet's first line. No
  need to paste them by hand any more; `--no-snippets` leaves them out. A new `_name.md` there applies to every later
  start. Lanes the hourly loop starts are unchanged.
- Before it opens anything, start takes the paths in `--area` (comma-separated; a plain path also covers everything
  under it, `*` globs work) plus every line of `briefs-src/hot-files.txt` the brief names, and lists
  (a) the open PRs of the `--cwd` checkout's GitHub repo (one GraphQL call) whose files match, and
  (b) the working or waiting lanes whose brief names one of those paths.
  Each hit prints `OVERLAP: #<n> <title> (lane <key>)` (`lane none` when no open lane owns the PR: the lane key is in
  the PR branch, or the lane linked `.../pull/<n>` in a report) or `OVERLAP: lane <key> (brief names <paths>)`, and
  start refuses (exit 2) with `REFUSED: ...`. Route the work to that lane; pass `--force` only when it really is
  separate work.
- Without `--area` it prints `NOTE: --area ... is recommended`, and still checks the hot files the brief names.
- When GitHub can't be reached (or `--cwd` has no GitHub origin) it prints `NOTE: open PRs not checked: <why>` and
  goes on with the lane check. A `--machine` lane checks lanes only (its `--cwd` is a path on that PC). Over 100 open
  PRs, or a PR with over 100 files, prints `NOTE: open PRs checked only in part`.
- A lane's brief is read without the rules start added to it, so a snippet naming a hot file never makes every lane
  overlap.
- "Names a path" is plain text matching, so a brief that only mentions a hot file ("follow DESIGN.md") counts too:
  that is what `--force` is for.
