import { CREDITS_PER_MICRO, type Micros } from "../../shared/protocol";

const RATE = BigInt(CREDITS_PER_MICRO);

export const CREDIT_UNIT = "credits";
export const CREDITS_PER_USD = CREDITS_PER_MICRO * 1_000_000;
export const RATE_LABEL = `${CREDITS_PER_USD.toLocaleString("en-US")} credits = $1`;

export function bucketName(base: string): string {
  return CREDITS_PER_MICRO === 1 ? base : `${base}_x${CREDITS_PER_MICRO}`;
}

export function toCredits(micros: Micros): bigint {
  if (!Number.isSafeInteger(micros)) throw new Error(`micro-USD amount must be a safe integer, got ${micros}`);
  return BigInt(micros) * RATE;
}

export function creemAmount(micros: Micros): string {
  if (micros <= 0) throw new Error(`Creem credit amounts must be positive, got ${micros} micros`);
  return toCredits(micros).toString();
}

export function readCredits(v: unknown): bigint {
  const s = String(v ?? "0").trim();
  if (!/^-?\d+$/.test(s)) throw new Error(`Creem returned a non-integer credit amount: ${s}`);
  return BigInt(s);
}

export function creditsToMicros(credits: bigint): Micros {
  return Number(credits / RATE);
}

export function num(credits: bigint): number {
  return Number(credits);
}

export function both(micros: Micros): { micros: Micros; credits: number } {
  return { micros, credits: num(toCredits(micros)) };
}

export function fromCreem(credits: bigint): { credits: number; micros: Micros; remainderCredits: number } {
  return { credits: num(credits), micros: creditsToMicros(credits), remainderCredits: num(credits % RATE) };
}

export function fmtCredits(credits: bigint | number): string {
  return `${BigInt(credits).toLocaleString("en-US")} credits`;
}

export function fmtUsdFromMicros(micros: Micros): string {
  const v = micros / 1_000_000;
  return `$${v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: v < 1 ? 6 : 2 })}`;
}
