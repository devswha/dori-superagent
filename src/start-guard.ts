import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Glob } from "bun";
import type { Deps } from "./harness.ts";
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

type OpenPr = { number: number; title: string; headRefName: string; files: { nodes: { path: string }[] } };

const QUERY = `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: OPEN, first: 100) { nodes { number title headRefName files(first: 100) { nodes { path } } } }
  }
}`;

async function githubRepo(d: Deps, cwd: string): Promise<string | undefined> {
  const r = await d.exec("git", ["-C", cwd, "remote", "get-url", "origin"]);
  if (r.code !== 0) return undefined;
  return /github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(r.stdout.trim())?.[1];
}

async function openPrs(d: Deps, repo: string): Promise<OpenPr[] | string> {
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
  return JSON.parse(r.stdout).data.repository.pullRequests.nodes;
}

/** The open lane that owns a PR: its key is in the PR's branch, or it linked the PR (`.../pull/<n>`) in a report. */
const ownerOf = (pr: OpenPr, lanes: readonly Lane[]): Lane | undefined => {
  const link = new RegExp(`/pull/${pr.number}\\b`);
  return lanes.find(
    (l) =>
      pr.headRefName.includes(l.key) ||
      link.test([...l.log.map((e) => e.text), ...(l.final?.evidence ?? [])].join("\n")),
  );
};

const readOr = (file: string): string => (existsSync(file) ? readFileSync(file, "utf8") : "");

/**
 * The check `dori start` runs before it opens a lane. The paths are `--area` plus every hot file the brief names; when
 * there are any, the open PRs of the `cwd` checkout's GitHub repo touching them and the working or waiting lanes whose
 * brief names them are overlaps. Returns the lines to print; throws a Refusal listing the overlaps unless `force`.
 */
export async function guardStart(
  d: Deps,
  brief: string,
  opts: { area?: string; cwd: string; force: boolean },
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
  const repo = await githubRepo(d, opts.cwd);
  const prs = repo === undefined ? `${opts.cwd} has no GitHub origin` : await openPrs(d, repo);
  if (typeof prs === "string") lines.push(`NOTE: open PRs not checked: ${prs}`);
  else
    for (const pr of prs) {
      if (!pr.files.nodes.some((f) => patterns.some((p) => matches(p, f.path)))) continue;
      const lane = ownerOf(pr, open);
      if (lane) named.add(lane.key);
      overlaps.push(`OVERLAP: #${pr.number} ${pr.title} (lane ${lane?.key ?? "none"})`);
    }
  for (const l of open) {
    if (named.has(l.key) || (l.status !== "working" && l.status !== "waiting")) continue;
    const hits = mentioned(readOr(l.brief), patterns);
    if (hits.length > 0) overlaps.push(`OVERLAP: lane ${l.key} (brief names ${hits.join(", ")})`);
  }
  const checked = `checked ${patterns.join(", ")}${repo ? ` against ${repo}` : ""}`;
  if (overlaps.length === 0) return [...lines, `NO OVERLAP: ${checked}`];
  if (opts.force) return [...lines, ...overlaps, `FORCED: starting despite the overlap (${checked})`];
  throw new Refusal(
    [...lines, ...overlaps, `REFUSED: route this work to the lane above, or pass --force (${checked})`].join("\n"),
  );
}
