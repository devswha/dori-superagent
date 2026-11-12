import type { Exec } from "../exec.ts";
import type { Labelled, SessionRef } from "../types.ts";
import { hcCall, isKind } from "./exec.ts";
import { isLocal, rows, str } from "./sessions.ts";

const labelsOf = (value: unknown): Record<string, string> =>
  typeof value === "object" && value !== null
    ? Object.fromEntries(Object.entries(value).filter((e): e is [string, string] => typeof e[1] === "string"))
    : {};

/** `hc get`: a local terminal's labels and launch folder; undefined when it is gone or another machine's. */
export async function inspect(exec: Exec, id: string): Promise<Labelled | undefined> {
  if (!isLocal(id)) return undefined;
  let result: Record<string, unknown>;
  try {
    result = await hcCall(exec, ["get", id]);
  } catch (e) {
    if (isKind(e, "not_found")) return undefined;
    throw e;
  }
  const cwd = str(result["cwd"]);
  return { labels: labelsOf(result["labels"]), ...(cwd === undefined ? {} : { cwd }) };
}

/** `hc label`: sets labels on a running terminal; false when it is gone. */
export async function setLabels(exec: Exec, id: string, labels: Readonly<Record<string, string>>): Promise<boolean> {
  try {
    await hcCall(exec, ["label", id, ...Object.entries(labels).map(([k, v]) => `${k}=${v}`)]);
    return true;
  } catch (e) {
    if (isKind(e, "not_found")) return false;
    throw e;
  }
}

/** This core's live terminals labelled `key=value`. */
export async function labelled(exec: Exec, key: string, value: string): Promise<SessionRef[]> {
  const out: SessionRef[] = [];
  for (const t of rows(await hcCall(exec, ["ls", "--label", `${key}=${value}`]))) {
    const id = str(t["address"]);
    if (isLocal(id) && t["state"] === "live") out.push({ runtime: "hc", id });
  }
  return out;
}
