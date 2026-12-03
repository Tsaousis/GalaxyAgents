import type { Micros } from "../../shared/protocol";

export const VERDA_INFERENCE_BASE = "https://inference.verda.com/v1";
export const VERDA_DEFAULT_MODEL = "deepseek-4-1-flash-1017";
export const VERDA_FALLBACK_MODEL = "glm-5-4";

const REQUEST_EXTRAS: Record<string, Record<string, unknown>> = {
  "deepseek-4-1-flash-1017": { reasoning_effort: "none" },
  "glm-5-4": { reasoning_effort: "low" },
  "kimi-k3-1-pro": { reasoning_effort: "none" },
};

const REASONING_TOKEN_ALLOWANCE: Record<string, number> = { "glm-5-4": 160 };

export function verdaModelRequestExtras(model: string): Record<string, unknown> {
  return REQUEST_EXTRAS[model] ?? {};
}

export function verdaModelTokenAllowance(model: string): number {
  return REASONING_TOKEN_ALLOWANCE[model] ?? 0;
}

export interface VerdaModelPrice {
  label: string;
  inputUsdPerMTok: number;
  outputUsdPerMTok: number;
}

export const VERDA_MODEL_PRICES: Record<string, VerdaModelPrice> = {
  "deepseek-4-1-flash-1017": { label: "DeepSeek V4.1 Flash", inputUsdPerMTok: 0.075, outputUsdPerMTok: 0.3 },
  "glm-5-4": { label: "GLM 5.4", inputUsdPerMTok: 0.98, outputUsdPerMTok: 3.08 },
  "kimi-k3-1-pro": { label: "Kimi K3.1 Pro", inputUsdPerMTok: 1.9, outputUsdPerMTok: 9.5 },
};

export function verdaCallCostMicros(model: string, tokensIn: number, tokensOut: number): Micros {
  const price = VERDA_MODEL_PRICES[model];
  if (!price) return 0;
  return Math.round((tokensIn * price.inputUsdPerMTok + tokensOut * price.outputUsdPerMTok) * 100) / 100;
}

export function verdaModelLabel(model: string): string {
  return VERDA_MODEL_PRICES[model]?.label ?? model;
}
