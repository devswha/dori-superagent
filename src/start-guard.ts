import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Glob } from "bun";
import type { Deps } from "./harness.ts";
import { FOOTER_MARK } from "./migrate-brief.ts";
import { Refusal } from "./refusal.ts";
import type { Lane } from "./store-types.ts";

/**
 * What `dori start` adds around a lane launch, from `$DORI_HOME/briefs-src/`: the standing-rule snippets (`_*.md`)
 * appended to every brief, and the overlap check against open PRs and open lanes (`--area`, plus `hot-files.txt`).
 */

const HEADING = "## Standing rules (added by dori start)";
const briefsSrc = (d: Deps): string => join(d.store.root, "briefs-src");

/** The snippets whose first line the brief does not already contain, under one heading; "" when none is missing. */
export function standingRules(d: Deps, brief: string): string {
  const dir = briefsSrc(d);
  if (!existsSync(dir)) return "";
  const missing = readdirSync(dir)
    .filter((f) => f.startsWith("_") && f.endsWith(".md"))
    .sort()
    .map((f) => readFileSync(join(dir, f), "utf8").trim())
    .filter((s) => s !== "" && !brief.includes(s.split("\n")[0]!.trim()));
  return missing.length === 0 ? "" : `${HEADING}\n\n${missing.join("\n\n")}`;
}

const GLOB_CHARS = /[*?[{]/;

/** A glob matches by glob rules; a plain path matches itself and, as a directory, everything under it. */
const matches = (pattern: string, path: string): boolean =>
  GLOB_CHARS.test(pattern)
    ? new Glob(pattern).match(path)
    : path === pattern || path.startsWith(`${pattern.replace(/\/+$/, "")}/`);

/** The path-like words of a text (`src/a.ts`, `DESIGN.md`), without a sentence's trailing dot. */
const pathsIn = (text: string): string[] =>
  (text.match(/[\w.@-]+(?:\/[\w.@-]+)+|[\w-]+\.[A-Za-z]\w*/g) ?? []).map((p) => p.replace(/\.+$/, ""));

const mentioned = (text: string, patterns: readonly string[]): string[] => {
  const paths = pathsIn(text);
  return patterns.filter((p) => paths.some((path) => matches(p, path)));
};

/** A lane's own brief: its copied brief without the standing rules and lane rules `dori start` added. */
const ownBrief = (text: string): string =>
  text.slice(0, Math.min(...[HEADING, FOOTER_MARK].map((m) => text.indexOf(m)).filter((i) => i >= 0), text.length));

type Page<T> = { nodes: T[]; pageInfo: { hasNextPage: boolean } };
type OpenPr = { number: number; title: string; headRefName: string; files: Page<{ path: string }> };

const QUERY = `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: OPEN, first: 100) {
      pageInfo { hasNextPage }
      nodes { number title headRefName files(first: 100) { pageInfo { hasNextPage } nodes { path } } }
    }
  }
}`;

async function githubRepo(d: Deps, cwd: string): Promise<string | undefined> {
  const r = await d.exec("git", ["-C", cwd, "remote", "get-url", "origin"]);
  if (r.code !== 0) return undefined;
  return /github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(r.stdout.trim())?.[1];
}

async function openPrs(d: Deps, repo: string): Promise<Page<OpenPr> | string> {
  const [owner, name] = repo.split("/") as [string, string];
  const r = await d.exec("gh", [
    "api",
    "graphql",
    "-f",
    `query=${QUERY}`,
    "-f",
    `owner=${owner}`,
    "-f",
    `name=${name}`,
  ]);
  if (r.code !== 0) return (r.stderr || r.stdout).trim() || `gh exited ${r.code}`;
  let prs: Page<OpenPr> | undefined;
  try {
    prs = JSON.parse(r.stdout)?.data?.repository?.pullRequests;
  } catch (e) {
    return `unreadable answer from gh: ${(e as Error).message}`;
  }
  return Array.isArray(prs?.nodes) ? prs : `unexpected answer from gh: ${r.stdout.trim().slice(0, 120)}`;
}

/**
 * The open lane that owns a PR: its key is a whole segment of the PR's branch (`feat/<key>`), or it linked the PR
 * (`<repo>/pull/<n>`) in a report or its evidence.
 */
const ownerOf = (pr: OpenPr, repo: string, lanes: readonly Lane[]): Lane | undefined => {
  const link = new RegExp(`${repo.replaceAll(".", "\\.")}/pull/${pr.number}\\b`);
  return lanes.find(
    (l) =>
      pr.headRefName.split("/").includes(l.key) ||
      link.test([...l.log.map((e) => e.text), ...(l.final?.evidence ?? [])].join("\n")),
  );
};

const readOr = (file: string): string => (existsSync(file) ? readFileSync(file, "utf8") : "");

/**
 * The check `dori start` runs before it opens a lane. The paths are `--area` plus every hot file the brief names; when
 * there are any, the open PRs of the `cwd` checkout's GitHub repo touching them and the working or waiting lanes whose
 * brief names them are overlaps. A `remote` lane's cwd is a path on another PC, so only lanes are checked for it.
 * Returns the lines to print; throws a Refusal listing the overlaps unless `force`.
 */
export async function guardStart(
  d: Deps,
  brief: string,
  opts: { area?: string; cwd: string; remote: boolean; force: boolean },
): Promise<string[]> {
  const lines: string[] = [];
  if (opts.area === undefined)
    lines.push("NOTE: --area <path or glob>[,...] is recommended: start then checks open PRs and lanes touching it");
  const hot = readOr(join(briefsSrc(d), "hot-files.txt"))
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("#"));
  const area = (opts.area ?? "")
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p !== "");
  const patterns = [...new Set([...area, ...mentioned(brief, hot)])];
  if (patterns.length === 0) return lines;

  const open = d.store.lanes().filter((l) => l.status !== "done" && l.status !== "lost");
  const overlaps: string[] = [];
  const named = new Set<string>();
  const repo = opts.remote ? undefined : await githubRepo(d, opts.cwd);
  const prs = opts.remote
    ? "a --machine lane's --cwd is a path on that PC"
    : repo === undefined
      ? `${opts.cwd} has no GitHub origin`
      : await openPrs(d, repo);
  if (typeof prs === "string") lines.push(`NOTE: open PRs not checked: ${prs}`);
  else {
    const cut = prs.pageInfo.hasNextPage || prs.nodes.some((pr) => pr.files.pageInfo.hasNextPage);
    if (cut) lines.push("NOTE: open PRs checked only in part: over 100 open PRs, or a PR with over 100 files");
    for (const pr of prs.nodes) {
      if (!pr.files.nodes.some((f) => patterns.some((p) => matches(p, f.path)))) continue;
      const lane = ownerOf(pr, repo!, open);
      if (lane) named.add(lane.key);
      overlaps.push(`OVERLAP: #${pr.number} ${pr.title} (lane ${lane?.key ?? "none"})`);
    }
  }
  for (const l of open) {
    if (named.has(l.key) || (l.status !== "working" && l.status !== "waiting")) continue;
    const hits = mentioned(ownBrief(readOr(l.brief)), patterns);
    if (hits.length > 0) overlaps.push(`OVERLAP: lane ${l.key} (brief names ${hits.join(", ")})`);
  }
  const checked = `checked ${patterns.join(", ")}${repo ? ` against ${repo}` : ""}`;
  if (overlaps.length === 0) return [...lines, `NO OVERLAP: ${checked}`];
  if (opts.force) return [...lines, ...overlaps, `FORCED: starting despite the overlap (${checked})`];
  throw new Refusal(
    [...lines, ...overlaps, `REFUSED: route this work to the lane above, or pass --force (${checked})`].join("\n"),
  );
}
