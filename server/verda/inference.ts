import { VERDA_FALLBACK_MODEL, VERDA_INFERENCE_BASE, verdaCallCostMicros, verdaModelRequestExtras, verdaModelTokenAllowance } from "./models";

export interface ChatRequest {
  system: string;
  user: string;
  schema?: { name: string; schema: Record<string, unknown> };
  maxTokens: number;
  signal?: AbortSignal;
}

export interface ChatReply {
  text: string;
  json: unknown;
  model: string;
  tokensIn: number;
  tokensOut: number;
  ms: number;
  costMicros: number;
  hedges: number;
  retries: number;
}

export class VerdaError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export interface VerdaInference {
  model: string;
  chat(req: ChatRequest): Promise<ChatReply>;
  tokensPerSecond(): number;
}

export const VERDA_CALL_TIMEOUT_MS = 6_000;
export const VERDA_HEDGE_AFTER_MS = 1_500;

function parseJsonLoose(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start < 0 || end <= start) return null;
    try {
      return JSON.parse(text.slice(start, end + 1));
    } catch {
      return null;
    }
  }
}

interface RawReply {
  text: string;
  tokensIn: number;
  tokensOut: number;
}

export function createVerdaInference(opts: {
  apiKey: string;
  model: string;
  fallbackModel?: string;
  baseUrl?: string;
  timeoutMs?: number;
  hedgeAfterMs?: number;
  maxTokensCap?: number;
}): VerdaInference {
  const base = opts.baseUrl ?? VERDA_INFERENCE_BASE;
  const fallback = opts.fallbackModel ?? VERDA_FALLBACK_MODEL;
  const timeoutMs = opts.timeoutMs ?? VERDA_CALL_TIMEOUT_MS;
  const hedgeAfterMs = opts.hedgeAfterMs ?? VERDA_HEDGE_AFTER_MS;
  let speed = 0;

  function body(model: string, req: ChatRequest): string {
    const out: Record<string, unknown> = {
      model,
      temperature: 0,
      max_tokens: Math.min(req.maxTokens + verdaModelTokenAllowance(model), opts.maxTokensCap ?? Number.POSITIVE_INFINITY),
      messages: [
        { role: "system", content: req.system },
        { role: "user", content: req.user },
      ],
      ...verdaModelRequestExtras(model),
    };
    if (req.schema) out.response_format = { type: "json_schema", json_schema: { name: req.schema.name, schema: req.schema.schema, strict: true } };
    return JSON.stringify(out);
  }

  async function once(model: string, req: ChatRequest, signal: AbortSignal): Promise<RawReply> {
    const res = await fetch(`${base}/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${opts.apiKey}`, "Content-Type": "application/json" },
      body: body(model, req),
      signal,
    });
    const text = await res.text();
    if (!res.ok) throw new VerdaError(`verda inference ${model} ${res.status}: ${text.slice(0, 200)}`, res.status);
    let parsed: { choices?: { message?: { content?: string | null } }[]; usage?: { prompt_tokens?: number; completion_tokens?: number } };
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new VerdaError(`verda inference ${model} returned non-JSON`, 502);
    }
    return {
      text: parsed.choices?.[0]?.message?.content ?? "",
      tokensIn: Number(parsed.usage?.prompt_tokens) || 0,
      tokensOut: Number(parsed.usage?.completion_tokens) || 0,
    };
  }

  function hedged(model: string, req: ChatRequest, counter: { hedges: number }): Promise<RawReply> {
    return new Promise((resolve, reject) => {
      const controls: AbortController[] = [];
      const errors: unknown[] = [];
      let settled = false;
      let hedgeTimer: ReturnType<typeof setTimeout> | undefined;
      const stopAll = () => {
        clearTimeout(hedgeTimer);
        clearTimeout(deadline);
        for (const c of controls) c.abort(new Error("hedge settled"));
      };
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        stopAll();
        fn();
      };
      const launch = () => {
        const control = new AbortController();
        controls.push(control);
        const signal = req.signal ? AbortSignal.any([control.signal, req.signal]) : control.signal;
        once(model, req, signal).then(
          (raw) => finish(() => resolve(raw)),
          (e) => {
            errors.push(e);
            if (req.signal?.aborted) finish(() => reject(e));
            else if (errors.length >= controls.length && controls.length >= 2) finish(() => reject(e));
            else if (controls.length < 2) {
              clearTimeout(hedgeTimer);
              counter.hedges++;
              launch();
            }
          },
        );
      };
      const deadline = setTimeout(
        () => finish(() => reject(new VerdaError(`verda inference ${model} timed out after ${timeoutMs}ms`, 504))),
        timeoutMs,
      );
      launch();
      hedgeTimer = setTimeout(() => {
        if (settled || controls.length >= 2) return;
        counter.hedges++;
        launch();
      }, hedgeAfterMs);
    });
  }

  async function chat(req: ChatRequest): Promise<ChatReply> {
    const started = Date.now();
    let model = opts.model;
    let retries = 0;
    const counter = { hedges: 0 };
    let raw: RawReply;
    try {
      raw = await hedged(model, req, counter);
    } catch (first) {
      if (req.signal?.aborted || fallback === model) throw first;
      retries = 1;
      model = fallback;
      try {
        raw = await hedged(model, req, counter);
      } catch (second) {
        throw new VerdaError(`${(first as Error).message}; retry on ${fallback} failed: ${(second as Error).message}`, 504);
      }
    }
    const hedges = counter.hedges;
    const ms = Date.now() - started;
    if (raw.tokensOut > 20 && ms > 0 && model === opts.model) {
      const measured = raw.tokensOut / (ms / 1000);
      speed = speed ? speed * 0.7 + measured * 0.3 : measured;
    }
    return {
      text: raw.text,
      json: req.schema ? parseJsonLoose(raw.text) : null,
      model,
      tokensIn: raw.tokensIn,
      tokensOut: raw.tokensOut,
      ms,
      costMicros: verdaCallCostMicros(model, raw.tokensIn, raw.tokensOut),
      hedges,
      retries,
    };
  }

  return { model: opts.model, chat, tokensPerSecond: () => Math.round(speed) };
}
