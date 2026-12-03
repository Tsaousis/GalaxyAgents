import type { JobBody, Micros } from "../shared/protocol";
import { PROVIDER_SHARE } from "../shared/protocol";

export const FRONTIER_MODEL = "claude-opus-5-5";
export const FRONTIER_INPUT_USD_PER_MTOK = 4;
export const FRONTIER_OUTPUT_USD_PER_MTOK = 20;

export const READ_PRICE_MICROS = 200;
export const RESEARCH_BASE_MICROS = 600;
export const RESEARCH_PER_PAGE_MICROS = 100;
export const VERDA_PRICE_MULTIPLIER = 3;

export const GPU_ATTEMPT_PRICE_MICROS = 50;
export const GPU_ATTEMPT_PROVIDER_MICROS = 40;
export const GPU_ATTEMPT_PLATFORM_MICROS = GPU_ATTEMPT_PRICE_MICROS - GPU_ATTEMPT_PROVIDER_MICROS;
export const GPU_ATTEMPTS_PER_JOB = 2;
export const GPU_JOB_EXPECTED_MICROS = GPU_ATTEMPT_PRICE_MICROS * GPU_ATTEMPTS_PER_JOB;

const PROVIDER_SHARE_PERCENT = Math.round(PROVIDER_SHARE * 100);

export function priceJob(body: JobBody): Micros {
  switch (body.kind) {
    case "read":
      return READ_PRICE_MICROS;
    case "research": {
      const pages = Math.max(1, Math.min(10, Math.floor(body.payload.maxPages || 1)));
      return RESEARCH_BASE_MICROS + RESEARCH_PER_PAGE_MICROS * pages;
    }
    case "gpu":
      return GPU_JOB_EXPECTED_MICROS;
  }
}

export function priceCloudJob(body: JobBody): Micros {
  return priceJob(body) * VERDA_PRICE_MULTIPLIER;
}

export function priceGpuAttempts(acceptedAttempts: number): { priceMicros: Micros; perProvider: Micros; platform: Micros } {
  const n = Math.max(0, Math.floor(acceptedAttempts));
  return { priceMicros: n * GPU_ATTEMPT_PRICE_MICROS, perProvider: GPU_ATTEMPT_PROVIDER_MICROS, platform: n * GPU_ATTEMPT_PLATFORM_MICROS };
}

export function providerShare(priceMicros: Micros): Micros {
  return Math.floor((priceMicros * PROVIDER_SHARE_PERCENT) / 100);
}

export function frontierEquivMicros(tokensIn: number, tokensOut: number): Micros {
  const input = Math.max(0, tokensIn || 0) * FRONTIER_INPUT_USD_PER_MTOK;
  const output = Math.max(0, tokensOut || 0) * FRONTIER_OUTPUT_USD_PER_MTOK;
  return Math.round(input + output);
}

export function splitPrice(priceMicros: Micros, providers: number): { perProvider: Micros; platform: Micros } {
  const providerPool = providerShare(priceMicros);
  const perProvider = providers > 0 ? Math.floor(providerPool / providers) : 0;
  return { perProvider, platform: priceMicros - perProvider * providers };
}
