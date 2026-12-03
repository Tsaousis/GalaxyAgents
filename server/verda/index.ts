import type { Capabilities, JobBody } from "../../shared/protocol";
import { createVerdaInference, type VerdaInference } from "./inference";
import { newUsage, runRead, runResearch } from "./jobs";
import { VERDA_DEFAULT_MODEL, verdaModelLabel } from "./models";
import type { CloudJobContext, CloudMetrics, CloudRunner } from "./types";

export type { CloudJobContext, CloudMetrics, CloudRunner } from "./types";

export const VERDA_DEVICE_ID = "verda";
export const VERDA_DEFAULT_CAPACITY = 8;
export const VERDA_DEFAULT_TOK_PER_SEC = 60;

export interface VerdaCloud extends CloudRunner {
  inference: VerdaInference;
  warmup(): Promise<{ ok: true; ms: number; tokPerSec: number } | { ok: false; error: string }>;
}

export function createVerdaCloud(opts: {
  apiKey: string;
  model?: string;
  capacity?: number;
  timeoutMs?: number;
  hedgeAfterMs?: number;
}): VerdaCloud {
  const model = opts.model || VERDA_DEFAULT_MODEL;
  const inference = createVerdaInference({ apiKey: opts.apiKey, model, timeoutMs: opts.timeoutMs, hedgeAfterMs: opts.hedgeAfterMs });
  const capacity = Math.max(1, opts.capacity ?? VERDA_DEFAULT_CAPACITY);

  function caps(): Capabilities {
    return {
      kind: "cloud",
      name: "Verda",
      platform: `Verda Inference · ${verdaModelLabel(model)} (${model})`,
      cores: capacity,
      ramGb: 0,
      llm: { model, tier: "medium", tokPerSec: inference.tokensPerSecond() || VERDA_DEFAULT_TOK_PER_SEC },
      gpu: null,
    };
  }

  async function run(body: JobBody, ctx: CloudJobContext) {
    const started = Date.now();
    const usage = newUsage();
    let result: unknown;
    if (body.kind === "read") result = await runRead(inference, body.payload, ctx, usage);
    else if (body.kind === "research") result = await runResearch(inference, body.payload, ctx, usage);
    else throw new Error(`Verda inference does not run ${body.kind} jobs`);
    const metrics: CloudMetrics = {
      ms: Date.now() - started,
      tokensIn: usage.tokensIn,
      tokensOut: usage.tokensOut,
      webRequests: usage.webRequests,
      costMicros: Math.round(usage.costMicros * 100) / 100,
      model: usage.models.size ? [...usage.models].join("+") : model,
      llmCalls: usage.llmCalls,
      hedges: usage.hedges,
      retries: usage.retries,
    };
    return { result, metrics };
  }

  async function warmup() {
    try {
      const reply = await inference.chat({
        system: "You answer in one short paragraph.",
        user: "In about sixty words, explain why a pool of idle laptops needs a reliable fallback tier.",
        maxTokens: 120,
      });
      return { ok: true as const, ms: reply.ms, tokPerSec: inference.tokensPerSecond() };
    } catch (e) {
      return { ok: false as const, error: String((e as Error)?.message ?? e) };
    }
  }

  return { id: VERDA_DEVICE_ID, owner: "verda.com", capacity, caps, run, inference, warmup };
}
