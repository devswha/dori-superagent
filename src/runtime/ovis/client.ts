import type { MachineConfig } from "./machines.ts";

const TIMEOUT_MS = 30_000;

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export class OvisError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** One PC's Ovis API: the routes Ovis already offers its own app, and nothing else. */
export class OvisClient {
  constructor(
    readonly name: string,
    private readonly config: MachineConfig,
    private readonly fetchFn: Fetch,
  ) {}

  private url(path: string): string {
    const m = this.config.machine;
    return `${this.config.url}/api/${m ? `machines/${encodeURIComponent(m)}/` : ""}${path}`;
  }

  async call(method: "GET" | "POST", path: string, body?: unknown): Promise<Response> {
    // No Origin and `x-herdr-machine: 1`: how Ovis admits a non-browser client's change (its own PC routes included).
    const headers: Record<string, string> = { "x-herdr-machine": "1" };
    if (this.config.token) headers["authorization"] = `Bearer ${this.config.token}`;
    if (this.config.device) headers["cookie"] = `ovis_device=${encodeURIComponent(this.config.device)}`;
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await this.fetchFn(this.url(path), {
      method,
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (res.ok) return res;
    let code = "http_error";
    let message = `${res.status}`;
    try {
      const e = ((await res.json()) as { error?: { code?: string; message?: string } }).error;
      if (e?.code) code = e.code;
      if (e?.message) message = e.message;
    } catch {
      // not JSON: the status alone says it
    }
    throw new OvisError(
      res.status,
      code,
      `ovis ${this.name} ${method} /api/${path.split("?")[0]}: ${code}: ${message}`,
    );
  }

  async json(method: "GET" | "POST", path: string, body?: unknown): Promise<Record<string, unknown>> {
    return (await (await this.call(method, path, body)).json()) as Record<string, unknown>;
  }

  async panes(): Promise<Record<string, unknown>[]> {
    const r = await this.json("GET", "session");
    return ((r["snapshot"] as Record<string, unknown> | undefined)?.["panes"] ?? []) as Record<string, unknown>[];
  }
}
