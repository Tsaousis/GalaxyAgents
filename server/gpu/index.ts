import type { GpuPayload, KernelToolchain } from "../../shared/protocol";
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

type CheckResult = { ok: true; msl: string } | { ok: false; error: string };

const translatorPath = fileURLToPath(new URL("./bin/nightshift-wgsl", import.meta.url));
const translatorCrate = fileURLToPath(new URL("./translator", import.meta.url));
const translatorTimeoutMs = 10_000;
const maxKernelBytes = 64 * 1024;
const cacheLimit = 512;

export const mslPrelude = "#pragma METAL fp contract(off)\n";

export function canonicalWgsl(wgsl: string): string {
  return wgsl.replace(/var\s*<\s*uniform\s*>/g, "var<storage, read>");
}

function sourceKey(wgsl: string): string {
  return new Bun.CryptoHasher("sha256").update(wgsl).digest("hex");
}

async function runTranslator(wgsl: string): Promise<CheckResult> {
  if (!existsSync(translatorPath)) {
    return {
      ok: false,
      error: `kernel toolchain unavailable: ${translatorPath} is missing; build it with cargo build --release --locked --manifest-path ${translatorCrate}/Cargo.toml && mkdir -p ${dirname(translatorPath)} && cp ${translatorCrate}/target/release/nightshift-wgsl ${translatorPath}`,
    };
  }
  const child = Bun.spawn([translatorPath], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  child.stdin.write(canonicalWgsl(wgsl));
  child.stdin.end();
  const timer = setTimeout(() => child.kill(), translatorTimeoutMs);
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  clearTimeout(timer);
  let reply: { ok: boolean; msl?: string; error?: string } | null = null;
  try {
    reply = JSON.parse(stdout);
  } catch {
    reply = null;
  }
  if (!reply) {
    return { ok: false, error: `kernel toolchain failed (exit ${code}): ${stderr.trim().slice(0, 2000) || "no output"}` };
  }
  if (reply.ok && typeof reply.msl === "string") {
    return { ok: true, msl: mslPrelude + reply.msl };
  }
  return { ok: false, error: reply.error ?? "unknown kernel error" };
}

export const gpuLimits = { maxWords: 4096, maxConcatBytes: 64 * 1024 * 1024, paramSlots: 16 };

export function f32Bits(value: number): number {
  return new Uint32Array(new Float32Array([value]).buffer)[0];
}

export function validateGpuPayload(payload: GpuPayload): string | null {
  if (!Number.isSafeInteger(payload.n) || payload.n < 0) return "n must be a non-negative integer";
  if (!Number.isInteger(payload.words) || payload.words < 1 || payload.words > gpuLimits.maxWords) {
    return `words must be an integer between 1 and ${gpuLimits.maxWords}`;
  }
  if (payload.reduce !== "sum" && payload.reduce !== "concat") return 'reduce must be "sum" or "concat"';
  if (!Array.isArray(payload.params) || payload.params.length > gpuLimits.paramSlots) {
    return `params must be an array of at most ${gpuLimits.paramSlots} u32 values`;
  }
  const badIndex = payload.params.findIndex((v) => !Number.isInteger(v) || v < 0 || v > 0xffffffff);
  if (badIndex >= 0) {
    return `params[${badIndex}] = ${payload.params[badIndex]} is not a u32; pass floats bit-cast with f32Bits and negatives as two's complement`;
  }
  if (payload.reduce === "concat" && payload.n * payload.words * 4 > gpuLimits.maxConcatBytes) {
    return `concat output of ${payload.n * payload.words * 4} bytes exceeds ${gpuLimits.maxConcatBytes}; use reduce "sum" or fewer invocations`;
  }
  if (!(payload.tolerance >= 0)) return "tolerance must be a non-negative number";
  return null;
}

export function createKernelToolchain(): KernelToolchain {
  const cache = new Map<string, Promise<CheckResult>>();
  return {
    async check(wgsl: string): Promise<CheckResult> {
      if (typeof wgsl !== "string" || wgsl.trim().length === 0) {
        return { ok: false, error: "kernel source is empty" };
      }
      if (wgsl.length > maxKernelBytes) {
        return { ok: false, error: `kernel source is ${wgsl.length} bytes; the limit is ${maxKernelBytes}` };
      }
      const key = sourceKey(wgsl);
      let pending = cache.get(key);
      if (!pending) {
        pending = runTranslator(wgsl);
        cache.set(key, pending);
        if (cache.size > cacheLimit) {
          const oldest = cache.keys().next().value;
          if (oldest !== undefined) cache.delete(oldest);
        }
      }
      return pending;
    },
  };
}
