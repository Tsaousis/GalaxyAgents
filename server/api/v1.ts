import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import type { JobView, TaskView } from "../../shared/protocol";
import spec from "../../docs/openapi.json";

export const API_PREFIX = "/api/v1";
export const MAX_PROMPT_CHARS = 8_000;
export const MAX_BODY_BYTES = 64 * 1024;
export const MAX_WAIT_SECONDS = 90;
export const MAX_IDEMPOTENCY_KEY_CHARS = 255;
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
const IDEMPOTENCY_MAX = 10_000;
const LIST_DEFAULT = 20;
const LIST_MAX = 50;

export interface ApiConfig {
  keys?: string[];
  corsOrigins?: string[];
}

export type SubmitResult =
  | { ok: true; task: TaskView }
  | { ok: false; status: number; code: string; message: string; retryAfterSec?: number; extra?: Record<string, unknown> };

export interface ApiV1Deps {
  publicUrl: string;
  config?: ApiConfig;
  submit(prompt: string, client: string | null): SubmitResult;
  getTask(id: string): TaskView | null;
  listTasks(): TaskView[];
  waitForTask(id: string, ms: number): Promise<void>;
  log(line: string): void;
}

export interface ApiV1 {
  handle(req: Request, url: URL, ipClient: string | null): Promise<Response>;
}

export function parseList(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

const digest = (s: string) => createHash("sha256").update(s).digest();
const isFinished = (t: TaskView) => t.state === "done" || t.state === "failed";
const iso = (ms: number) => new Date(ms).toISOString();

class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly headers: Record<string, string> = {},
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export function createApiV1(deps: ApiV1Deps): ApiV1 {
  const base = deps.publicUrl.replace(/\/+$/, "");
  const keyDigests = (deps.config?.keys ?? []).filter(Boolean).map(digest);
  const origins = deps.config?.corsOrigins?.length ? deps.config.corsOrigins : ["*"];
  const anyOrigin = origins.includes("*");
  const idempotency = new Map<string, { taskId: string; promptHash: string; at: number }>();
  const document = { ...spec, servers: [{ url: base }] };

  if (keyDigests.length === 0) deps.log(`api v1: API_KEYS is not set, ${API_PREFIX} accepts unauthenticated requests`);

  function corsHeaders(req: Request): Record<string, string> {
    const h: Record<string, string> = {
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Authorization, Content-Type, Idempotency-Key, X-API-Key",
      "Access-Control-Expose-Headers": "Location, Retry-After, X-Request-Id, Idempotent-Replayed",
      "Access-Control-Max-Age": "86400",
    };
    if (anyOrigin) h["Access-Control-Allow-Origin"] = "*";
    else {
      h.Vary = "Origin";
      const origin = req.headers.get("origin");
      if (origin && origins.includes(origin)) h["Access-Control-Allow-Origin"] = origin;
    }
    return h;
  }

  function authenticate(req: Request): string | null {
    if (keyDigests.length === 0) return null;
    const header = req.headers.get("authorization");
    const bearer = header && /^Bearer\s+(.+)$/i.exec(header)?.[1]?.trim();
    const presented = bearer || req.headers.get("x-api-key")?.trim();
    if (!presented) throw new ApiError(401, "unauthorized", "Send your API key as 'Authorization: Bearer <key>'.", { "WWW-Authenticate": 'Bearer realm="api"' });
    const d = digest(presented);
    let match = false;
    for (const k of keyDigests) if (timingSafeEqual(k, d)) match = true;
    if (!match) throw new ApiError(401, "unauthorized", "The API key is not valid.", { "WWW-Authenticate": 'Bearer realm="api", error="invalid_token"' });
    return `key:${d.toString("hex").slice(0, 12)}`;
  }

  function jobResource(j: JobView) {
    return {
      id: j.id,
      key: j.key,
      kind: j.kind,
      title: j.title,
      round: j.round,
      status: j.state,
      price_micros: j.priceMicros,
      attempts: j.attempts.length,
      devices: [...new Set(j.attempts.map((a) => a.deviceId))],
      verification: j.verification ?? null,
      result: j.result ?? null,
      result_url: j.state === "accepted" ? `${base}/api/jobs/${encodeURIComponent(j.id)}/result` : null,
    };
  }

  function taskResource(t: TaskView, withJobs = true) {
    const accepted = t.jobs.filter((j) => j.state === "accepted");
    const verified = accepted.filter((j) => j.verification?.ok);
    const id = encodeURIComponent(t.id);
    return {
      id: t.id,
      object: "task" as const,
      status: t.state,
      finished: isFinished(t),
      prompt: t.prompt,
      answer: t.answer ?? null,
      error: t.state === "failed" ? { code: "task_failed", message: t.error ?? "task failed" } : null,
      created_at: iso(t.createdAt),
      finished_at: t.finishedAt ? iso(t.finishedAt) : null,
      progress: {
        jobs_total: t.jobs.length,
        jobs_accepted: accepted.length,
        jobs_failed: t.jobs.filter((j) => j.state === "failed").length,
        devices: new Set(t.jobs.flatMap((j) => j.attempts.map((a) => a.deviceId))).size,
      },
      verification: {
        jobs_verified: verified.length,
        by_redundancy: verified.filter((j) => j.verification?.method === "redundancy").length,
        by_evidence: verified.filter((j) => j.verification?.method === "evidence").length,
      },
      cost: {
        provider_micros: t.cost.providerMicros,
        platform_micros: t.cost.platformMicros,
        orchestrator_micros: t.cost.orchestratorMicros,
        total_micros: t.cost.providerMicros + t.cost.platformMicros,
        frontier_equivalent_micros: t.cost.frontierEquivMicros,
      },
      notes: t.notes.map((n) => ({ at: iso(n.t), text: n.text })),
      ...(withJobs ? { jobs: t.jobs.map(jobResource) } : {}),
      links: { self: `${base}${API_PREFIX}/tasks/${id}`, dashboard: `${base}/dash` },
    };
  }

  function waitSeconds(url: URL): number {
    const raw = url.searchParams.get("wait");
    if (raw === null || raw === "") return 0;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 0 || n > MAX_WAIT_SECONDS) {
      throw new ApiError(400, "invalid_request", `wait must be a whole number of seconds from 0 to ${MAX_WAIT_SECONDS}.`, {}, { param: "wait" });
    }
    return n;
  }

  async function settled(id: string, seconds: number): Promise<TaskView | null> {
    const first = deps.getTask(id);
    if (!first || isFinished(first) || seconds === 0) return first;
    await deps.waitForTask(id, seconds * 1000);
    return deps.getTask(id);
  }

  async function readPrompt(req: Request): Promise<string> {
    const type = req.headers.get("content-type") ?? "";
    if (!/^application\/(.+\+)?json\b/i.test(type)) throw new ApiError(415, "unsupported_media_type", "Send the body as Content-Type: application/json.");
    if (Number(req.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) throw new ApiError(413, "payload_too_large", `The body may be at most ${MAX_BODY_BYTES} bytes.`);
    const text = await req.text();
    if (Buffer.byteLength(text) > MAX_BODY_BYTES) throw new ApiError(413, "payload_too_large", `The body may be at most ${MAX_BODY_BYTES} bytes.`);
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new ApiError(400, "invalid_json", "The body is not valid JSON.");
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new ApiError(400, "invalid_request", "The body must be a JSON object.");
    const prompt = (body as { prompt?: unknown }).prompt;
    if (typeof prompt !== "string") throw new ApiError(400, "invalid_request", "prompt is required and must be a string.", {}, { param: "prompt" });
    const trimmed = prompt.trim();
    if (!trimmed) throw new ApiError(400, "invalid_request", "prompt must not be empty.", {}, { param: "prompt" });
    if (trimmed.length > MAX_PROMPT_CHARS) throw new ApiError(400, "invalid_request", `prompt may be at most ${MAX_PROMPT_CHARS} characters.`, {}, { param: "prompt" });
    return trimmed;
  }

  async function createTask(req: Request, url: URL, client: string | null): Promise<{ status: number; body: unknown; headers?: Record<string, string> }> {
    const wait = waitSeconds(url);
    const prompt = await readPrompt(req);
    const idemKey = req.headers.get("idempotency-key")?.trim();
    if (idemKey && idemKey.length > MAX_IDEMPOTENCY_KEY_CHARS) {
      throw new ApiError(400, "invalid_request", `Idempotency-Key may be at most ${MAX_IDEMPOTENCY_KEY_CHARS} characters.`, {}, { param: "Idempotency-Key" });
    }
    const slot = idemKey ? `${client ?? "local"}\n${idemKey}` : null;
    const promptHash = digest(prompt).toString("hex");
    const now = Date.now();
    let taskId: string | null = null;
    let replayed = false;
    const prior = slot ? idempotency.get(slot) : undefined;
    if (prior && now - prior.at < IDEMPOTENCY_TTL_MS && deps.getTask(prior.taskId)) {
      if (prior.promptHash !== promptHash) throw new ApiError(409, "idempotency_conflict", "This Idempotency-Key was already used with a different prompt.");
      taskId = prior.taskId;
      replayed = true;
    }
    if (!taskId) {
      const r = deps.submit(prompt, client);
      if (!r.ok) throw new ApiError(r.status, r.code, r.message, r.retryAfterSec ? { "Retry-After": String(r.retryAfterSec) } : {}, r.extra);
      taskId = r.task.id;
      if (slot) {
        if (idempotency.size >= IDEMPOTENCY_MAX) for (const [k, v] of idempotency) if (now - v.at >= IDEMPOTENCY_TTL_MS || idempotency.size >= IDEMPOTENCY_MAX) idempotency.delete(k);
        idempotency.set(slot, { taskId, promptHash, at: now });
      }
    }
    const task = (await settled(taskId, wait))!;
    const resource = taskResource(task);
    return {
      status: wait > 0 && resource.finished ? 200 : 202,
      body: resource,
      headers: { Location: resource.links.self, ...(replayed ? { "Idempotent-Replayed": "true" } : {}) },
    };
  }

  async function route(req: Request, url: URL, ipClient: string | null): Promise<{ status: number; body: unknown; headers?: Record<string, string> }> {
    const path = url.pathname.replace(/\/+$/, "");
    const method = req.method === "HEAD" ? "GET" : req.method;
    const allow = (methods: string) => new ApiError(405, "method_not_allowed", `${req.method} is not supported here.`, { Allow: methods });

    if (path === `${API_PREFIX}/openapi.json`) {
      if (method !== "GET") throw allow("GET");
      return { status: 200, body: document };
    }
    if (path === API_PREFIX) {
      if (method !== "GET") throw allow("GET");
      return { status: 200, body: { name: spec.info.title, version: spec.info.version, auth: keyDigests.length > 0 ? "bearer" : "none", openapi: `${base}${API_PREFIX}/openapi.json`, tasks: `${base}${API_PREFIX}/tasks` } };
    }

    const keyClient = authenticate(req);
    const client = keyClient ?? ipClient;

    if (path === `${API_PREFIX}/tasks`) {
      if (method === "POST") return createTask(req, url, client);
      if (method !== "GET") throw allow("GET, POST");
      const raw = url.searchParams.get("limit");
      const limit = raw === null ? LIST_DEFAULT : Number(raw);
      if (!Number.isInteger(limit) || limit < 1 || limit > LIST_MAX) throw new ApiError(400, "invalid_request", `limit must be a whole number from 1 to ${LIST_MAX}.`, {}, { param: "limit" });
      const data = deps
        .listTasks()
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, limit)
        .map((t) => taskResource(t, false));
      return { status: 200, body: { object: "list", data } };
    }
    if (path.startsWith(`${API_PREFIX}/tasks/`)) {
      const rest = path.slice(`${API_PREFIX}/tasks/`.length);
      if (rest && !rest.includes("/")) {
        if (method !== "GET") throw allow("GET");
        let id: string;
        try {
          id = decodeURIComponent(rest);
        } catch {
          throw new ApiError(400, "invalid_request", "The task id is not valid.");
        }
        const task = await settled(id, waitSeconds(url));
        if (!task) throw new ApiError(404, "task_not_found", `No task with id '${id}'.`);
        return { status: 200, body: taskResource(task) };
      }
    }
    throw new ApiError(404, "not_found", `No such endpoint: ${req.method} ${url.pathname}`);
  }

  return {
    async handle(req, url, ipClient) {
      const requestId = `req_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
      const headers: Record<string, string> = { ...corsHeaders(req), "X-Request-Id": requestId, "Cache-Control": "no-store" };
      if (req.method === "OPTIONS") return new Response(null, { status: 204, headers });
      let out: { status: number; body: unknown; headers?: Record<string, string> };
      try {
        out = await route(req, url, ipClient);
      } catch (e) {
        if (e instanceof ApiError) {
          out = { status: e.status, body: { error: { code: e.code, message: e.message, ...e.extra, request_id: requestId } }, headers: e.headers };
        } else {
          deps.log(`api v1 ${req.method} ${url.pathname} ${requestId} error: ${String((e as Error)?.stack ?? e)}`);
          out = { status: 500, body: { error: { code: "internal_error", message: "Something went wrong on our side.", request_id: requestId } } };
        }
      }
      const res = Response.json(out.body, { status: out.status, headers: { ...headers, ...out.headers } });
      return req.method === "HEAD" ? new Response(null, { status: res.status, headers: res.headers }) : res;
    },
  };
}
