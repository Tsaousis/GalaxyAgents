// Joins the pool as a full LLM worker on any OS, using a local OpenAI-compatible server (Ollama by default).
// bun worker/local.ts --server https://<coordinator> --name "My MacBook" [--model qwen2.5:7b] [--tier medium]
import { hostname, cpus, totalmem, platform, release } from "node:os";
import { createHash } from "node:crypto";
import type { Capabilities, DeviceKind, DeviceStatus, LlmTier, ServerToWorker, WebPage, WebResult, WorkerToServer } from "../shared/protocol";
import { PROTOCOL_VERSION } from "../shared/protocol";
import { createVerdaInference } from "../server/verda/inference";
import { newUsage, runRead, runResearch } from "../server/verda/jobs";
import type { CloudJobContext } from "../server/verda/types";

function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
}

const server = (arg("server", process.env.SERVER) ?? "http://localhost:8790").replace(/\/$/, "");
const name = arg("name") ?? hostname().replace(/\.local$/, "");
const model = arg("model", process.env.MODEL ?? "qwen2.5:7b")!;
const llmBase = (arg("llm", process.env.LLM_BASE_URL) ?? "http://localhost:11434/v1").replace(/\/$/, "");
const tier = (arg("tier") ?? (/(^|[^\d.])(0\.5|1\.5|1|2|3)b/i.test(model) ? "small" : "medium")) as LlmTier;
const requestedKind = arg("kind");
const kind: DeviceKind =
  requestedKind === "mac" || requestedKind === "iphone" || requestedKind === "ipad" || requestedKind === "web"
    ? requestedKind
    : platform() === "darwin"
      ? "mac"
      : "web";
const platformLabel = arg("platform") ?? `${platform() === "darwin" ? "macOS" : platform()} ${release()}`;
const reportedCores = arg("cores") === undefined ? cpus().length : Number(arg("cores"));
const reportedRamGb = arg("ram") === undefined ? Math.round(totalmem() / 2 ** 30) : Number(arg("ram"));
const llmTimeoutMs = Number(arg("timeout", process.env.LLM_TIMEOUT_MS ?? "120000")) || 120_000;
const llmMaxTokens = Number(arg("max-tokens", process.env.LLM_MAX_TOKENS ?? "")) || undefined;
const deviceId = `local-${createHash("sha256").update(`${hostname()}|${name}`).digest("hex").slice(0, 16)}`;

const llm = createVerdaInference({
  apiKey: "local",
  model,
  fallbackModel: model,
  baseUrl: llmBase,
  timeoutMs: llmTimeoutMs,
  hedgeAfterMs: 1e9,
  maxTokensCap: llmMaxTokens,
});
let tokPerSec = 20;

const caps = (): Capabilities => ({
  kind,
  name,
  platform: `${platformLabel} · ${model} (local)`,
  cores: reportedCores,
  ramGb: reportedRamGb,
  llm: { model, tier, tokPerSec: llm.tokensPerSecond() || tokPerSec },
  gpu: null,
});

const say = (s: string) => console.log(`${new Date().toTimeString().slice(0, 8)}  ${s}`);
let ws: WebSocket | null = null;
let busy = 0;
const cancels = new Map<string, AbortController>();
const send = (m: WorkerToServer) => ws?.readyState === WebSocket.OPEN && ws.send(JSON.stringify(m));
const status = (): DeviceStatus => ({ state: busy ? "busy" : "idle", charging: null, battery: null });

async function proxy<T>(leaseId: string, path: string, body: unknown, signal: AbortSignal): Promise<T> {
  const res = await fetch(`${server}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Lease": leaseId },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) throw new Error(`${path} ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return (await res.json()) as T;
}

async function run(msg: Extract<ServerToWorker, { t: "assign" }>) {
  const started = Date.now();
  const control = new AbortController();
  cancels.set(msg.leaseId, control);
  busy++;
  send({ t: "status", status: status() });
  say(`assigned ${msg.kind} "${msg.title}"`);
  try {
    if (msg.kind === "gpu") throw new Error("this worker has no GPU runner");
    const ctx: CloudJobContext = {
      taskId: "",
      leaseId: msg.leaseId,
      deadline: msg.deadlineMs,
      signal: control.signal,
      search: async (query, limit) => (await proxy<{ results: WebResult[] }>(msg.leaseId, "/k/search", { query, limit }, control.signal)).results,
      fetch: (url, maxChars) => proxy<WebPage>(msg.leaseId, "/k/fetch", { url, maxChars }, control.signal),
      progress: (note) => send({ t: "progress", leaseId: msg.leaseId, note }),
    };
    const usage = newUsage();
    const result = msg.kind === "read" ? await runRead(llm, msg.payload, ctx, usage) : await runResearch(llm, msg.payload, ctx, usage);
    if (control.signal.aborted) return;
    send({ t: "result", leaseId: msg.leaseId, ok: true, result, metrics: { ms: Date.now() - started, tokensIn: usage.tokensIn, tokensOut: usage.tokensOut, webRequests: usage.webRequests } });
    say(`done in ${((Date.now() - started) / 1000).toFixed(1)}s`);
  } catch (e) {
    if (control.signal.aborted) return;
    send({ t: "result", leaseId: msg.leaseId, ok: false, error: (e as Error).message, metrics: { ms: Date.now() - started } });
    say(`failed: ${(e as Error).message}`);
  } finally {
    cancels.delete(msg.leaseId);
    busy--;
    send({ t: "status", status: status() });
  }
}

function connect() {
  ws = new WebSocket(`${server.replace(/^http/, "ws")}/ws/worker`);
  ws.onopen = () => send({ t: "hello", v: PROTOCOL_VERSION, deviceId, owner: name, caps: caps(), status: status() });
  ws.onmessage = (ev) => {
    const msg = JSON.parse(String(ev.data)) as ServerToWorker;
    if (msg.t === "ping") send({ t: "pong" });
    else if (msg.t === "welcome") say(`joined ${server} as "${name}" (${model}, ${tier}); earned ${(msg.earnedMicros / 1e6).toFixed(4)} credits-$`);
    else if (msg.t === "assign") void run(msg);
    else if (msg.t === "cancel") cancels.get(msg.leaseId)?.abort(new Error(msg.reason));
    else if (msg.t === "settled") say(`${msg.accepted ? "accepted" : "rejected"}: +${msg.paidMicros} credits (${msg.detail})`);
  };
  ws.onclose = (ev) => {
    if (ev.reason.includes("replaced")) {
      say("another worker with the same name took over; exiting");
      process.exit(0);
    }
    say(`disconnected (${ev.code} ${ev.reason}); retrying in 3s`);
    setTimeout(connect, 3000);
  };
  ws.onerror = () => {};
}

say(`warming up ${model} at ${llmBase}`);
try {
  const r = await llm.chat({ system: "Reply in one short sentence.", user: "Say hello to the pool.", maxTokens: 40 });
  if (r.ms > 0 && r.tokensOut > 0) tokPerSec = Math.max(1, Math.round(r.tokensOut / (r.ms / 1000)));
  say(`model ready: ${r.ms}ms, ~${tokPerSec} tok/s`);
} catch (e) {
  say(`cannot reach the model: ${(e as Error).message}\n  install Ollama (https://ollama.com), then: ollama pull ${model}`);
  process.exit(1);
}
connect();
