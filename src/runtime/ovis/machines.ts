// Another PC's panes, reached through an Ovis HTTP API: `$DORI_HOME/machines.json` names each PC. See docs/remote-lanes.md.
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * One entry of `$DORI_HOME/machines.json`. `url` is the Ovis that answers; with `machine` the requests go through it to
 * one of its PCs (`/api/machines/<machine>/...`): a PC it holds through the relay, so no SSH or open port is on the
 * path. `device` is a paired-device token (sent as the `ovis_device` cookie), `token` the Ovis token (a Bearer header);
 * neither is needed for this PC's own Ovis on a loopback address, which lets this PC in. `agent` is the command a lane
 * runs there, when it is not this PC's DORI_AGENT_CMD.
 */
export type MachineConfig = {
  readonly url: string;
  readonly token?: string;
  readonly device?: string;
  readonly machine?: string;
  readonly agent?: string;
};

export const MACHINE_RE = /^[a-z][a-z0-9-]{0,40}$/;

const loopback = (url: string): boolean => ["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname);

export function loadMachines(root: string): Record<string, MachineConfig> {
  const path = join(root, "machines.json");
  if (!existsSync(path)) return {};
  if (process.platform !== "win32" && (statSync(path).mode & 0o077) !== 0) {
    process.stderr.write(`dori: ${path} may hold Ovis credentials and is readable by others; run chmod 600 on it\n`);
  }
  const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  const out: Record<string, MachineConfig> = {};
  for (const [name, v] of Object.entries(raw)) {
    const c = (v ?? {}) as Partial<MachineConfig>;
    if (!MACHINE_RE.test(name))
      throw new Error(`machines.json: machine name ${JSON.stringify(name)} must match ${MACHINE_RE}`);
    if (typeof c.url !== "string" || !/^https?:\/\//.test(c.url))
      throw new Error(`machines.json: ${name}.url must be an http(s) URL`);
    if (typeof c.token !== "string" && typeof c.device !== "string" && !loopback(c.url))
      throw new Error(`machines.json: ${name} needs a token or a device token (only a loopback Ovis needs neither)`);
    if (c.machine !== undefined && (typeof c.machine !== "string" || !/^[A-Za-z0-9-]{1,64}$/.test(c.machine)))
      throw new Error(`machines.json: ${name}.machine must be an Ovis PC id`);
    if (c.agent !== undefined && (typeof c.agent !== "string" || !/^[A-Za-z0-9_./ =-]+$/.test(c.agent)))
      throw new Error(`machines.json: ${name}.agent must be a plain command line`);
    out[name] = {
      url: c.url.replace(/\/+$/, ""),
      ...(c.token !== undefined ? { token: c.token } : {}),
      ...(c.device !== undefined ? { device: c.device } : {}),
      ...(c.machine !== undefined ? { machine: c.machine } : {}),
      ...(c.agent !== undefined ? { agent: c.agent } : {}),
    };
  }
  return out;
}
