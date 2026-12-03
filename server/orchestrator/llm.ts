import Anthropic from "@anthropic-ai/sdk";

export interface ModelCall<T> {
  data: T;
  ms: number;
  micros: number;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
}

interface Rates {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

const RATES: Record<string, Rates> = {
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
  "claude-opus-5": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  "claude-sonnet-5": { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
};

export const DEFAULT_MODEL = "claude-sonnet-5-5";

export function modelName(): string {
  return process.env.ORCH_MODEL?.trim() || DEFAULT_MODEL;
}

export function fastModelName(): string {
  return process.env.ORCH_FAST_MODEL?.trim() || "claude-haiku-5-5";
}

function effortLevel(): "low" | "medium" | "high" {
  const value = process.env.ORCH_EFFORT?.trim();
  return value === "medium" || value === "high" ? value : "low";
}

function fastMode(model: string): boolean {
  return process.env.ORCH_SPEED === "fast" && model.startsWith("claude-opus-5-5");
}

let client: Anthropic | null = null;

function anthropic(): Anthropic {
  if (!client) client = new Anthropic({ timeout: 45_000, maxRetries: 1 });
  return client;
}

function thinkingFor(model: string): Record<string, unknown> {
  if (process.env.ORCH_THINKING === "adaptive") return { thinking: { type: "adaptive" } };
  if (model.startsWith("claude-sonnet-5-5")) return { thinking: { type: "between_tools" } };
  if (model.startsWith("claude-haiku-5-5")) return { thinking: { type: "disabled" } };
  return {};
}

function fallbackFor(model: string): Record<string, unknown> {
  if (model.startsWith("claude-opus-5-5") || model.startsWith("claude-sonnet-5-5")) {
    return { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" };
  }
  return { betas: [] };
}

export function costMicros(model: string, usage: { input_tokens?: number | null; output_tokens?: number | null; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null }, fast: boolean): number {
  const key = Object.keys(RATES).find((k) => model === k || model.startsWith(k + "-")) ?? "claude-opus-5-5";
  const rates = RATES[key]!;
  const multiplier = fast ? 2 : 1;
  const total =
    (usage.input_tokens ?? 0) * rates.input +
    (usage.output_tokens ?? 0) * rates.output +
    (usage.cache_read_input_tokens ?? 0) * rates.cacheRead +
    (usage.cache_creation_input_tokens ?? 0) * rates.cacheWrite;
  return Math.max(1, Math.round(total * multiplier));
}

export async function callStructured<T>(system: string, user: string, schema: Record<string, unknown>, maxTokens: number, modelOverride?: string): Promise<ModelCall<T>> {
  const model = modelOverride ?? modelName();
  const fast = fastMode(model);
  const started = performance.now();
  const request: Record<string, unknown> = {
    model,
    max_tokens: maxTokens,
    system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
    messages: [{ role: "user", content: user }],
    output_config: { effort: effortLevel(), format: { type: "json_schema", schema } },
    ...thinkingFor(model),
    ...fallbackFor(model),
  };
  if (fast) request.speed = "fast";
  const response = (await anthropic().beta.messages.create(request as never)) as unknown as Anthropic.Beta.BetaMessage;
  const ms = performance.now() - started;
  const micros = costMicros(model, response.usage as never, fast);
  if (response.stop_reason === "refusal") throw Object.assign(new Error(`model refused: ${JSON.stringify(response.stop_details ?? null)}`), { micros });
  if (response.stop_reason === "max_tokens") throw Object.assign(new Error(`model output truncated at ${maxTokens} tokens`), { micros });
  const text = response.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
  let data: T;
  try {
    data = JSON.parse(text) as T;
  } catch {
    throw Object.assign(new Error(`model returned invalid JSON: ${text.slice(0, 200)}`), { micros });
  }
  return {
    data,
    ms,
    micros,
    model: response.model,
    inputTokens: response.usage.input_tokens ?? 0,
    outputTokens: response.usage.output_tokens ?? 0,
    cacheReadTokens: response.usage.cache_read_input_tokens ?? 0,
  };
}

export async function warmCache(system: string, schema: Record<string, unknown>): Promise<void> {
  const model = modelName();
  await anthropic().beta.messages.create({
    model,
    max_tokens: 1,
    system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
    messages: [{ role: "user", content: "warm up" }],
    output_config: { effort: effortLevel(), format: { type: "json_schema", schema } },
    ...thinkingFor(model),
    ...fallbackFor(model),
  } as never);
}
