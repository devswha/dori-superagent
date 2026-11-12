// Where Dori's hc sessions show in Ovis: agents (lanes, duty, an `up` lead) each get a workspace of their own named
// after them, helper terminals (the loops) a tab each in one shared "dori-tools" workspace. With the lead's
// `ovis.worktree` they claim a linked checkout of the lead's repository, which is what nests a workspace under the
// repository in Ovis's sidebar; herdr-app documents no label for that grouping other than this.
import { readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Deps } from "./harness.ts";
import { refText } from "./refs.ts";
import { spawnExec } from "./runtime/exec.ts";
import { ConfigError } from "./runtime/select.ts";
import type { CreateSpec, SessionRef, SessionRole, SessionRuntime } from "./runtime/types.ts";

type Labels = Readonly<Record<string, string>>;
type Repo = { readonly repo_key: string; readonly repo_name: string; readonly repo_root: string };
type Placing = { readonly name: string; readonly role: SessionRole; readonly cwd: string };

export const TOOLS = "dori-tools";
const isTool = (role: SessionRole): boolean => role === "duty-loop" || role === "hourly-loop";
const newId = (): string => `ovis-${crypto.randomUUID()}`;
const real = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

/** `"place": false` in `$DORI_HOME/config.json` turns placing off; no file or no key = on. */
export function placeOn(root: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(join(root, "config.json"), "utf8"));
  } catch (e) {
    if ((e as { code?: unknown }).code === "ENOENT") return true;
    throw new ConfigError(`config.json: ${e instanceof Error ? e.message : String(e)}`);
  }
  const value =
    typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>)["place"] : undefined;
  if (value === undefined) return true;
  if (typeof value !== "boolean") throw new ConfigError(`config.json: "place" must be true or false`);
  return value;
}

/** The repository named by an `ovis.worktree` label; undefined when there is none or it is not Ovis's shape. */
function repoOf(labels: Labels | undefined): Repo | undefined {
  let value: unknown;
  try {
    value = JSON.parse(labels?.["ovis.worktree"] ?? "null");
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null) return undefined;
  const { repo_key, repo_name, repo_root } = value as Record<string, unknown>;
  return typeof repo_key === "string" && typeof repo_name === "string" && typeof repo_root === "string"
    ? { repo_key, repo_name, repo_root }
    : undefined;
}

/** Ovis's `git_id` (dev:ino:birthtime of the git folder) when `cwd` is the top of a linked checkout of `repo`. */
async function gitId(cwd: string, repo: Repo): Promise<string | undefined> {
  const argv = ["-C", cwd, "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir", "--git-dir"];
  const { code, stdout } = await spawnExec("git", argv);
  const [top, common, own] = stdout.split("\n");
  if (code !== 0 || !top || !common || !own) return undefined;
  if (real(common) !== real(repo.repo_key) || real(top) !== real(cwd) || real(top) === real(repo.repo_root))
    return undefined;
  const found = statSync(real(own));
  return `${found.dev}:${found.ino}:${found.birthtimeMs}`;
}

const worktree = (repo: Repo, checkout: string, id: string | undefined): string =>
  JSON.stringify({ ...repo, checkout_path: checkout, is_linked_worktree: true, ...(id ? { git_id: id } : {}) });

/** The dori-tools space of this repository a live helper already sits in, else a new one. */
async function toolsSpace(rt: SessionRuntime, repo: Repo | undefined): Promise<string> {
  for (const ref of (await rt.labelled?.("ovis.workspace", TOOLS)) ?? []) {
    const labels = (await rt.inspect?.(ref))?.labels;
    const space = labels?.["herdr.space"];
    if (space && repoOf(labels)?.repo_key === repo?.repo_key) return space;
  }
  return newId();
}

async function labelsFor(d: Deps, rt: SessionRuntime, lead: Labels, s: Placing): Promise<Labels> {
  const repo = repoOf(lead);
  if (isTool(s.role))
    return {
      "herdr.space": await toolsSpace(rt, repo),
      "herdr.tab": newId(),
      "ovis.workspace": TOOLS,
      "ovis.tab": s.name,
      ...(repo ? { "ovis.worktree": worktree(repo, d.store.root, undefined) } : {}),
    };
  return {
    "herdr.space": newId(),
    "herdr.tab": newId(),
    "ovis.workspace": s.name,
    ...(repo ? { "ovis.worktree": worktree(repo, s.cwd, await gitId(s.cwd, repo)) } : {}),
  };
}

/** The labels of `from` when it is a local hc terminal with `herdr.space`, on hc, with placing on; else undefined. */
async function sourceOf(d: Deps, rt: SessionRuntime, from: SessionRef | undefined): Promise<Labels | undefined> {
  if (rt.kind !== "hc" || from?.runtime !== "hc" || rt.inspect === undefined || !placeOn(d.store.root))
    return undefined;
  const labels = (await rt.inspect(from))?.labels;
  return labels?.["herdr.space"] ? labels : undefined;
}

/** `spec` with its place labels (and `herdr.seen=0`) when `from` (default: the lead) is placed; else unchanged. */
export async function placed(
  d: Deps,
  rt: SessionRuntime,
  spec: CreateSpec,
  from: SessionRef | undefined = d.store.roles().lead,
): Promise<CreateSpec> {
  const lead = await sourceOf(d, rt, from);
  return lead === undefined
    ? spec
    : { ...spec, labels: { ...(await labelsFor(d, rt, lead, spec)), "herdr.seen": "0" } };
}

/**
 * `dori place`: gives the running local hc sessions (duty, the loops, open lanes) that have no `herdr.space` the place a
 * new one would get, one line each; placed ones are skipped, so it can run again. PLACE_NONE (exit 1) when the lead
 * has no place or placing is off. The lead is never relabelled.
 */
export async function placeRunning(d: Deps): Promise<number> {
  const rt = d.runtimes.for({ runtime: "hc", id: "" });
  const { lead, ...roles } = d.store.roles();
  const source = await sourceOf(d, rt, lead);
  if (source === undefined || rt.inspect === undefined || rt.label === undefined) {
    console.log(`PLACE_NONE lead ${lead === undefined ? "-" : refText(lead)} has no herdr.space, or "place" is false`);
    return 1;
  }
  type Target = { name: string; role: SessionRole; ref: SessionRef; cwd?: string };
  const targets: Target[] = [
    ...Object.entries(roles).flatMap(([role, ref]) => (ref ? [{ name: role, role: role as SessionRole, ref }] : [])),
    ...d.store
      .lanes()
      .filter((l) => l.status !== "done" && l.status !== "lost" && l.remote === undefined)
      .map((l) => ({ name: l.key, role: "lane" as const, ref: l.sessionRef, cwd: l.cwd })),
  ];
  for (const t of targets) {
    if (t.ref.runtime !== "hc") continue;
    const now = await rt.inspect(t.ref);
    if (now?.labels["herdr.space"]) {
      console.log(`SKIP ${t.name} ${refText(t.ref)} already placed`);
      continue;
    }
    const cwd = now?.cwd ?? t.cwd ?? d.store.root;
    const done = now !== undefined && (await rt.label(t.ref, await labelsFor(d, rt, source, { ...t, cwd })));
    console.log(`${done ? "PLACED" : "GONE"} ${t.name} ${refText(t.ref)}`);
  }
  return 0;
}
