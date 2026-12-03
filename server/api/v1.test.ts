import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JobSpec, StepInput, StepOutput } from "../../shared/protocol";
import { startCoordinator, type Coordinator } from "../coordinator";
import type { Billing, BillingDeps } from "../creem/index";
import { startSimDevice, type SimDevice } from "../sim";
import spec from "../../docs/openapi.json";

const KEY = "test-key-one";
const ORIGIN = "https://org.example";

const wgsl = [
  "struct Params { v: array<u32, 16> }",
  "@group(0) @binding(0) var<storage, read> params: Params;",
  "@group(0) @binding(1) var<storage, read_write> out: array<u32>;",
  "@compute @workgroup_size(64)",
  "fn main(@builtin(global_invocation_id) gid: vec3<u32>) {",
  "  if (gid.x >= params.v[0]) { return; }",
  "  out[gid.x] = params.v[2] ^ (params.v[1] + gid.x);",
  "}",
].join("\n");

const shard = (i: number): JobSpec => ({
  key: `shard-${i}`,
  title: `GPU sum shard ${i}`,
  kind: "gpu",
  payload: { wgsl, n: 20_000, words: 2, params: [20_000, i * 20_000, 7], reduce: "sum", tolerance: 1e-6 },
});

function billing(_deps: BillingDeps): Billing {
  return { handle: async () => null, onCharge() {} };
}

async function step(input: StepInput): Promise<StepOutput> {
  if (input.prompt.startsWith("slow")) await Bun.sleep(1_200);
  if (input.prompt.startsWith("explode")) throw new Error("planner exploded");
  if (input.prompt.startsWith("distribute") && input.round === 0) return { done: false, jobs: [shard(0), shard(1)] };
  return { done: true, answer: `answer to: ${input.prompt}` };
}

function start(name: string, api?: { keys?: string[]; corsOrigins?: string[] }, seed = 5_000_000) {
  const dbPath = join(tmpdir(), `galaxyagents-api-${name}-${process.pid}-${Date.now()}.sqlite`);
  const coord = startCoordinator({
    port: 0,
    hostname: "127.0.0.1",
    dbPath,
    publicUrl: "https://pool.example",
    webDist: join(import.meta.dir, "..", "..", "web", "dist"),
    web: { search: async () => [], fetch: async () => { throw new Error("no web in this test"); } } as never,
    toolchain: { check: async () => ({ ok: true, msl: "kernel void main0() { }" }) },
    createOrchestrator: () => ({ step }),
    createBilling: billing,
    seedWalletMicros: seed,
    api,
    log: () => {},
  });
  return { coord, dbPath };
}

function stop(s: { coord: Coordinator; dbPath: string }) {
  s.coord.stop();
  for (const suffix of ["", "-wal", "-shm"]) rmSync(s.dbPath + suffix, { force: true });
}

const post = (url: string, body: unknown, headers: Record<string, string> = {}, query = "") =>
  fetch(`${url}/api/v1/tasks${query}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

describe("open API (no keys configured)", () => {
  let s: ReturnType<typeof start>;
  const sims: SimDevice[] = [];
  beforeAll(async () => {
    s = start("open");
    for (const id of ["api-web-1", "api-web-2", "api-web-3"]) sims.push(startSimDevice(s.coord.url, { id, profile: "web", workMs: [20, 60] }, () => {}));
    for (let i = 0; i < 100 && s.coord.snapshot().devices.filter((d) => d.online).length < 3; i++) await Bun.sleep(30);
  });
  afterAll(() => {
    for (const sim of sims) sim.stop();
    stop(s);
  });

  test("POST returns 202 with id and status URL, GET polls to the answer", async () => {
    const res = await post(s.coord.url, { prompt: "  hello  " });
    expect(res.status).toBe(202);
    const task = await res.json();
    expect(task.object).toBe("task");
    expect(task.prompt).toBe("hello");
    expect(task.finished).toBe(false);
    expect(task.links.self).toBe(`https://pool.example/api/v1/tasks/${task.id}`);
    expect(res.headers.get("location")).toBe(task.links.self);
    expect(res.headers.get("x-request-id")).toMatch(/^req_/);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");

    const done = await (await fetch(`${s.coord.url}/api/v1/tasks/${task.id}?wait=10`)).json();
    expect(done.status).toBe("done");
    expect(done.finished).toBe(true);
    expect(done.answer).toBe("answer to: hello");
    expect(done.error).toBeNull();
    expect(typeof done.finished_at).toBe("string");
  });

  test("a submitted prompt is distributed to devices, verified, and matches the dashboard's task", async () => {
    const res = await post(s.coord.url, { prompt: "distribute this" }, {}, "?wait=30");
    expect(res.status).toBe(200);
    const task = await res.json();
    expect(task.status).toBe("done");
    expect(task.jobs.length).toBe(2);
    expect(task.progress).toMatchObject({ jobs_total: 2, jobs_accepted: 2, jobs_failed: 0 });
    expect(task.progress.devices).toBeGreaterThanOrEqual(2);
    expect(task.verification).toMatchObject({ jobs_verified: 2, by_redundancy: 2 });
    for (const job of task.jobs) {
      expect(job.status).toBe("accepted");
      expect(job.verification.ok).toBe(true);
      expect(job.devices.length).toBeGreaterThanOrEqual(2);
      expect(job.result_url).toBe(`https://pool.example/api/jobs/${job.id}/result`);
    }
    expect(task.cost.total_micros).toBe(task.cost.provider_micros + task.cost.platform_micros);
    expect(task.cost.total_micros).toBeGreaterThan(0);

    const dash = s.coord.snapshot().tasks.find((t) => t.id === task.id)!;
    expect(dash.answer).toBe(task.answer);
    expect(dash.jobs.map((j) => j.id)).toEqual(task.jobs.map((j: { id: string }) => j.id));
    const legacy = await (await fetch(`${s.coord.url}/api/tasks/${task.id}`)).json();
    expect(legacy.state).toBe("done");
  });

  test("a failed task reports a stable error object", async () => {
    const task = await (await post(s.coord.url, { prompt: "explode" }, {}, "?wait=10")).json();
    expect(task.status).toBe("failed");
    expect(task.finished).toBe(true);
    expect(task.answer).toBeNull();
    expect(task.error).toEqual({ code: "task_failed", message: "planner exploded" });
  });

  test("wait returns 202 when the task outlasts the window", async () => {
    const res = await post(s.coord.url, { prompt: "slow one" }, {}, "?wait=1");
    expect(res.status).toBe(202);
    const task = await res.json();
    expect(task.finished).toBe(false);
    const done = await (await fetch(`${s.coord.url}/api/v1/tasks/${task.id}?wait=10`)).json();
    expect(done.status).toBe("done");
  });

  test("validation errors use one JSON shape", async () => {
    const cases: [Response, number, string][] = [
      [await post(s.coord.url, "{nope"), 400, "invalid_json"],
      [await post(s.coord.url, []), 400, "invalid_request"],
      [await post(s.coord.url, {}), 400, "invalid_request"],
      [await post(s.coord.url, { prompt: 5 }), 400, "invalid_request"],
      [await post(s.coord.url, { prompt: "   " }), 400, "invalid_request"],
      [await post(s.coord.url, { prompt: "x".repeat(8_001) }), 400, "invalid_request"],
      [await post(s.coord.url, { prompt: "x" }, {}, "?wait=abc"), 400, "invalid_request"],
      [await post(s.coord.url, { prompt: "x" }, {}, "?wait=91"), 400, "invalid_request"],
      [await post(s.coord.url, { prompt: "x" }, { "Content-Type": "text/plain" }), 415, "unsupported_media_type"],
      [await post(s.coord.url, { prompt: "x", pad: "y".repeat(70_000) }), 413, "payload_too_large"],
      [await fetch(`${s.coord.url}/api/v1/tasks/t_missing`), 404, "task_not_found"],
      [await fetch(`${s.coord.url}/api/v1/nope`), 404, "not_found"],
      [await fetch(`${s.coord.url}/api/v1/tasks?limit=0`), 400, "invalid_request"],
      [await fetch(`${s.coord.url}/api/v1/tasks/t_missing`, { method: "DELETE" }), 405, "method_not_allowed"],
    ];
    for (const [res, status, code] of cases) {
      const body = await res.json();
      expect([res.status, body.error?.code]).toEqual([status, code]);
      expect(typeof body.error.message).toBe("string");
      expect(body.error.request_id).toBe(res.headers.get("x-request-id"));
    }
    const missing = await (await post(s.coord.url, {})).json();
    expect(missing.error.param).toBe("prompt");
  });

  test("Idempotency-Key replays the original task and rejects a different prompt", async () => {
    const headers = { "Idempotency-Key": "order-42" };
    const first = await post(s.coord.url, { prompt: "idem" }, headers, "?wait=10");
    const a = await first.json();
    expect(first.headers.get("idempotent-replayed")).toBeNull();
    const second = await post(s.coord.url, { prompt: "idem" }, headers);
    const b = await second.json();
    expect(b.id).toBe(a.id);
    expect(second.headers.get("idempotent-replayed")).toBe("true");
    const clash = await post(s.coord.url, { prompt: "something else" }, headers);
    expect(clash.status).toBe(409);
    expect((await clash.json()).error.code).toBe("idempotency_conflict");
  });

  test("list returns recent tasks without job detail", async () => {
    const list = await (await fetch(`${s.coord.url}/api/v1/tasks?limit=2`)).json();
    expect(list.object).toBe("list");
    expect(list.data.length).toBe(2);
    expect(list.data[0].jobs).toBeUndefined();
    expect(Date.parse(list.data[0].created_at)).toBeGreaterThanOrEqual(Date.parse(list.data[1].created_at));
  });

  test("the pool's two-task limit surfaces as 429 busy with Retry-After", async () => {
    const a = await post(s.coord.url, { prompt: "slow a" });
    const b = await post(s.coord.url, { prompt: "slow b" });
    const c = await post(s.coord.url, { prompt: "slow c" });
    expect([a.status, b.status, c.status]).toEqual([202, 202, 429]);
    expect((await c.json()).error.code).toBe("busy");
    expect(Number(c.headers.get("retry-after"))).toBeGreaterThan(0);
    const ids = [(await a.json()).id, (await b.json()).id];
    for (const id of ids) await fetch(`${s.coord.url}/api/v1/tasks/${id}?wait=10`);
  });

  test("the legacy dashboard endpoint keeps its contract", async () => {
    const res = await fetch(`${s.coord.url}/api/tasks`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ prompt: "legacy" }) });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Object.keys(body)).toEqual(["taskId"]);
    const bad = await fetch(`${s.coord.url}/api/tasks`, { method: "POST", body: "{}" });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: "prompt is required" });
    const viaApi = await (await fetch(`${s.coord.url}/api/v1/tasks/${body.taskId}?wait=10`)).json();
    expect(viaApi.answer).toBe("answer to: legacy");
  });

  test("OpenAPI document is served and covers the routes", async () => {
    const doc = await (await fetch(`${s.coord.url}/api/v1/openapi.json`)).json();
    expect(doc.openapi).toBe(spec.openapi);
    expect(doc.servers).toEqual([{ url: "https://pool.example" }]);
    expect(Object.keys(doc.paths)).toEqual(["/api/v1/tasks", "/api/v1/tasks/{id}", "/api/v1/openapi.json"]);
    const index = await (await fetch(`${s.coord.url}/api/v1`)).json();
    expect(index.auth).toBe("none");
  });
});

describe("API keys and CORS allow-list", () => {
  let s: ReturnType<typeof start>;
  beforeAll(() => {
    s = start("keys", { keys: [KEY, "test-key-two"], corsOrigins: [ORIGIN] });
  });
  afterAll(() => stop(s));

  test("requests without a valid key get 401", async () => {
    const none = await post(s.coord.url, { prompt: "x" });
    expect(none.status).toBe(401);
    expect(none.headers.get("www-authenticate")).toContain("Bearer");
    expect((await none.json()).error.code).toBe("unauthorized");
    const wrong = await post(s.coord.url, { prompt: "x" }, { Authorization: "Bearer nope" });
    expect(wrong.status).toBe(401);
    expect((await fetch(`${s.coord.url}/api/v1/tasks`)).status).toBe(401);
    expect((await fetch(`${s.coord.url}/api/v1/tasks/t_x`)).status).toBe(401);
    expect(s.coord.snapshot().tasks.length).toBe(0);
  });

  test("Bearer and X-API-Key both work; the spec stays public", async () => {
    const a = await post(s.coord.url, { prompt: "with bearer" }, { Authorization: `Bearer ${KEY}` }, "?wait=10");
    expect(a.status).toBe(200);
    const b = await post(s.coord.url, { prompt: "with header" }, { "X-API-Key": "test-key-two" }, "?wait=10");
    expect(b.status).toBe(200);
    expect((await fetch(`${s.coord.url}/api/v1/openapi.json`)).status).toBe(200);
    expect((await (await fetch(`${s.coord.url}/api/v1`)).json()).auth).toBe("bearer");
  });

  test("each key is limited to 3 submissions a minute", async () => {
    const headers = { Authorization: `Bearer ${KEY}` };
    const statuses: number[] = [];
    let last: Response | undefined;
    for (let i = 0; i < 3; i++) {
      last = await post(s.coord.url, { prompt: `burst ${i}` }, headers, "?wait=10");
      statuses.push(last.status);
    }
    expect(statuses).toEqual([200, 200, 429]);
    expect((await last!.json()).error.code).toBe("rate_limited");
    expect(Number(last!.headers.get("retry-after"))).toBeGreaterThan(0);
    const other = await post(s.coord.url, { prompt: "other key" }, { "X-API-Key": "test-key-two" }, "?wait=10");
    expect(other.status).toBe(200);
  });

  test("CORS preflight needs no key and only echoes allowed origins", async () => {
    const preflight = (origin: string) =>
      fetch(`${s.coord.url}/api/v1/tasks`, { method: "OPTIONS", headers: { Origin: origin, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "authorization, content-type" } });
    const ok = await preflight(ORIGIN);
    expect(ok.status).toBe(204);
    expect(ok.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    expect(ok.headers.get("access-control-allow-headers")).toContain("Authorization");
    expect(ok.headers.get("vary")).toBe("Origin");
    const other = await preflight("https://evil.example");
    expect(other.headers.get("access-control-allow-origin")).toBeNull();
    const dash = await fetch(`${s.coord.url}/api/state`, { headers: { Origin: "https://evil.example" } });
    expect(dash.headers.get("access-control-allow-origin")).toBe("*");
  });
});

describe("empty wallet", () => {
  test("402 insufficient_funds", async () => {
    const s = start("broke", undefined, 0);
    const res = await post(s.coord.url, { prompt: "x" });
    expect(res.status).toBe(402);
    const body = await res.json();
    expect(body.error.code).toBe("insufficient_funds");
    expect(body.error.balanceMicros).toBe(0);
    stop(s);
  });
});

describe("tasks survive a restart", () => {
  test("a finished task is still readable from the store", async () => {
    const s = start("restart");
    const task = await (await post(s.coord.url, { prompt: "remember me" }, {}, "?wait=10")).json();
    s.coord.stop();
    const again = startCoordinator({
      port: 0,
      hostname: "127.0.0.1",
      dbPath: s.dbPath,
      publicUrl: "https://pool.example",
      webDist: join(import.meta.dir, "..", "..", "web", "dist"),
      web: {} as never,
      toolchain: { check: async () => ({ ok: true, msl: "" }) },
      createOrchestrator: () => ({ step }),
      createBilling: billing,
      log: () => {},
    });
    const read = await (await fetch(`${again.url}/api/v1/tasks/${task.id}`)).json();
    expect(read.answer).toBe("answer to: remember me");
    stop({ coord: again, dbPath: s.dbPath });
  });
});
