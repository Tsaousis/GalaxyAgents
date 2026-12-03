import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { GalaxyClient, type FetchLike } from "../src/client.js";
import { loadConfig } from "../src/config.js";
import { createServer } from "../src/server.js";

interface Call {
  method: string;
  path: string;
  headers: Record<string, string>;
  body?: unknown;
}

type Route = (call: Call) => { status?: number; json: unknown };

function mockApi(route: Route) {
  const calls: Call[] = [];
  const fetchImpl: FetchLike = async (input, init) => {
    const call: Call = {
      method: init?.method ?? "GET",
      path: new URL(input).pathname,
      headers: (init?.headers ?? {}) as Record<string, string>,
      ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}),
    };
    calls.push(call);
    const out = route(call);
    return new Response(JSON.stringify(out.json), { status: out.status ?? 200, headers: { "Content-Type": "application/json" } });
  };
  return { calls, fetchImpl };
}

async function connect(fetchImpl: FetchLike, env: Record<string, string> = {}) {
  let clock = 0;
  const server = createServer(new GalaxyClient(loadConfig({ GALAXY_AGENTS_URL: "http://coordinator.test/", ...env }), fetchImpl), {
    pollIntervalMs: 1000,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  });
  const client = new Client({ name: "test", version: "0.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await client.callTool({ name, arguments: args });
    const text = (res.content as { type: string; text: string }[])[0]!.text;
    let data: any;
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
    return { isError: res.isError === true, data };
  };
  return { client, call };
}

function task(state: string, extra: Record<string, unknown> = {}) {
  return {
    id: "t_1",
    prompt: "how many moons does Mars have",
    state,
    notes: [{ t: 1, text: "planning" }],
    jobs: [
      { id: "j1", kind: "research", title: "a", state: "accepted" },
      { id: "j2", kind: "read", title: "b", state: state === "done" ? "accepted" : "running" },
    ],
    cost: { providerMicros: 100, platformMicros: 25, frontierEquivMicros: 9000, orchestratorMicros: 5 },
    createdAt: 1_700_000_000_000,
    ...extra,
  };
}

test("lists the five tools with descriptions and schemas", async () => {
  const { client } = await connect(mockApi(() => ({ json: {} })).fetchImpl);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), ["get_task", "list_compute", "list_tasks", "run_prompt", "submit_task"]);
  for (const t of tools) assert.ok((t.description ?? "").length > 40, `${t.name} needs a description`);
  assert.deepEqual(tools.find((t) => t.name === "run_prompt")!.inputSchema.required, ["prompt"]);
});

test("submit_task posts the prompt and returns the task id", async () => {
  const api = mockApi(() => ({ json: { taskId: "t_1" } }));
  const { call } = await connect(api.fetchImpl);
  const res = await call("submit_task", { prompt: "  hello  " });
  assert.equal(res.isError, false);
  assert.deepEqual(res.data, { taskId: "t_1", state: "planning", finished: false });
  assert.deepEqual(api.calls, [
    { method: "POST", path: "/api/tasks", headers: { Accept: "application/json", "Content-Type": "application/json" }, body: { prompt: "hello" } },
  ]);
});

test("sends the bearer token only when one is configured", async () => {
  const api = mockApi(() => ({ json: { tasks: [] } }));
  const { call } = await connect(api.fetchImpl, { GALAXY_AGENTS_TOKEN: "s3cret" });
  const res = await call("list_tasks");
  assert.equal(api.calls[0]!.headers.Authorization, "Bearer s3cret");
  assert.ok(!JSON.stringify(res.data).includes("s3cret"));
});

test("run_prompt polls until the task is done and returns the answer", async () => {
  let polls = 0;
  const api = mockApi((c) => {
    if (c.method === "POST") return { json: { taskId: "t_1" } };
    polls++;
    return { json: polls < 3 ? task("running") : task("done", { answer: "Two: Phobos and Deimos.", finishedAt: 1_700_000_060_000 }) };
  });
  const { call } = await connect(api.fetchImpl);
  const res = await call("run_prompt", { prompt: "how many moons does Mars have" });
  assert.equal(res.isError, false);
  assert.equal(res.data.state, "done");
  assert.equal(res.data.finished, true);
  assert.equal(res.data.answer, "Two: Phobos and Deimos.");
  assert.deepEqual(res.data.jobs, { total: 2, accepted: 2, failed: 0, active: 0 });
  assert.equal(res.data.costMicros, 130);
  assert.equal(polls, 3);
  assert.equal(api.calls.filter((c) => c.method === "POST").length, 1);
});

test("run_prompt returns the task id when the wait runs out", async () => {
  const api = mockApi((c) => (c.method === "POST" ? { json: { taskId: "t_1" } } : { json: task("running") }));
  const { call } = await connect(api.fetchImpl);
  const res = await call("run_prompt", { prompt: "slow", wait_seconds: 3 });
  assert.equal(res.isError, false);
  assert.equal(res.data.taskId, "t_1");
  assert.equal(res.data.finished, false);
  assert.equal(res.data.answer, undefined);
  assert.equal(api.calls.filter((c) => c.method === "GET").length, 4);
});

test("get_task reads one task without waiting by default", async () => {
  const api = mockApi(() => ({ json: task("failed", { error: "no devices" }) }));
  const { call } = await connect(api.fetchImpl);
  const res = await call("get_task", { task_id: "t 1" });
  assert.equal(api.calls.length, 1);
  assert.equal(api.calls[0]!.path, "/api/tasks/t%201");
  assert.equal(res.data.state, "failed");
  assert.equal(res.data.error, "no devices");
  assert.equal(res.data.finished, true);
});

test("API errors come back as tool errors with status and code", async () => {
  const api = mockApi((c) =>
    c.method === "POST" ? { status: 402, json: { error: "wallet is empty", code: "insufficient_funds" } } : { status: 404, json: { error: "task not found" } },
  );
  const { call } = await connect(api.fetchImpl);
  const submit = await call("submit_task", { prompt: "x" });
  assert.equal(submit.isError, true);
  assert.deepEqual(submit.data, { error: "wallet is empty", httpStatus: 402, code: "insufficient_funds" });
  const get = await call("get_task", { task_id: "nope" });
  assert.equal(get.isError, true);
  assert.deepEqual(get.data, { error: "task not found", httpStatus: 404 });
});

test("an unreachable coordinator is reported without throwing", async () => {
  const { call } = await connect(async () => {
    throw new Error("ECONNREFUSED");
  });
  const res = await call("list_compute");
  assert.equal(res.isError, true);
  assert.equal(res.data.code, "unreachable");
  assert.match(res.data.error, /http:\/\/coordinator\.test/);
});

test("invalid arguments are rejected before any API call", async () => {
  const api = mockApi(() => ({ json: { taskId: "t_1" } }));
  const { call } = await connect(api.fetchImpl);
  const res = await call("run_prompt", { prompt: "   ", wait_seconds: 99999 });
  assert.equal(res.isError, true);
  assert.equal(api.calls.length, 0);
});

test("list_compute summarises devices and leaves out owners and the ledger", async () => {
  const dev = (id: string, online: boolean, state: string, gpu: boolean, tier: string | null) => ({
    id,
    owner: "alice@example.com",
    caps: {
      kind: "mac",
      name: id,
      platform: "macOS",
      cores: 8,
      ramGb: 16,
      gpu: gpu ? { name: "M2", score: 10 } : null,
      llm: tier ? { model: "m", tier, tokPerSec: 30 } : null,
    },
    status: { state, charging: true, battery: 1 },
    online,
    earnedMicros: 5,
    jobsAccepted: 1,
    jobsRejected: 0,
    reputation: 0.9,
    joinedAt: 1,
  });
  const api = mockApi(() => ({
    json: {
      devices: [dev("a", true, "idle", true, "medium"), dev("b", true, "busy", false, "small"), dev("c", true, "away", true, null), dev("d", false, "idle", true, null)],
      tasks: [],
      ledger: [{ id: "l1", account: "requester", amountMicros: 1 }],
    },
  }));
  const { call } = await connect(api.fetchImpl);
  const res = await call("list_compute");
  assert.equal(api.calls[0]!.path, "/api/state");
  assert.deepEqual(res.data.summary, { online: 3, available: 2, idle: 1, busy: 1, gpu: 1, llmSmall: 1, llmMedium: 1 });
  assert.deepEqual(res.data.devices.map((d: { id: string }) => d.id), ["a", "b", "c"]);
  assert.ok(!JSON.stringify(res.data).includes("alice"));
  assert.ok(!JSON.stringify(res.data).includes("ledger"));
  const all = await call("list_compute", { include_offline: true });
  assert.equal(all.data.devices.length, 4);
});

test("config defaults, trims and validates", () => {
  assert.deepEqual(loadConfig({}), { baseUrl: "http://localhost:8790", requestTimeoutMs: 30_000 });
  assert.deepEqual(loadConfig({ GALAXY_AGENTS_URL: " https://x.test/base/ ", GALAXY_AGENTS_TOKEN: " tok ", GALAXY_AGENTS_TIMEOUT_MS: "5000" }), {
    baseUrl: "https://x.test/base",
    token: "tok",
    requestTimeoutMs: 5000,
  });
  assert.throws(() => loadConfig({ GALAXY_AGENTS_URL: "ftp://x" }), /http or https/);
  assert.throws(() => loadConfig({ GALAXY_AGENTS_URL: "not a url" }), /not a valid URL/);
});
