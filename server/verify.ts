import type { Finding, GpuPayload, GpuResult } from "../shared/protocol";
import { normalizeForQuote } from "../shared/protocol";
import { urlKey } from "./keenable";

export const MIN_QUOTE_CHARS = 20;

export const CHANNEL_LEVEL_SLACK = 3;

const decodedBytes = new WeakMap<object, Uint8Array | null>();

export function decodeBytes(result: GpuResult): Uint8Array | null {
  if (decodedBytes.has(result)) return decodedBytes.get(result) ?? null;
  let bytes: Uint8Array | null = null;
  if (typeof result.b64 === "string") {
    try {
      bytes = new Uint8Array(Buffer.from(result.b64, "base64"));
    } catch {
      bytes = null;
    }
  }
  decodedBytes.set(result, bytes);
  return bytes;
}

export function gpuShapeError(result: unknown, payload: GpuPayload): string | null {
  if (!result || typeof result !== "object") return "result is not an object";
  const r = result as GpuResult;
  if (payload.reduce === "sum") {
    if (!Array.isArray(r.sum)) return "missing sum";
    if (r.sum.length !== payload.words) return `sum has ${r.sum.length} words, expected ${payload.words}`;
    if (!r.sum.every((x) => typeof x === "number" && Number.isFinite(x))) return "sum has non-numeric values";
    return null;
  }
  if (typeof r.b64 !== "string") return "missing b64";
  const bytes = decodeBytes(r);
  if (!bytes) return "b64 does not decode";
  const expected = payload.n * payload.words * 4;
  if (bytes.length !== expected) return `buffer has ${bytes.length} bytes, expected ${expected}`;
  return null;
}

export function gpuAgree(a: GpuResult, b: GpuResult, payload: GpuPayload): boolean {
  const tolerance = Math.max(0, payload.tolerance || 0);
  if (payload.reduce === "sum") {
    const x = a.sum ?? [];
    const y = b.sum ?? [];
    if (x.length !== y.length) return false;
    for (let i = 0; i < x.length; i++) {
      const scale = Math.max(Math.abs(x[i]), Math.abs(y[i]));
      if (scale === 0) continue;
      if (Math.abs(x[i] - y[i]) > tolerance * scale) return false;
    }
    return true;
  }
  const x = decodeBytes(a);
  const y = decodeBytes(b);
  if (!x || !y || x.length !== y.length) return false;
  if (x.length === 0) return true;
  const allowed = Math.floor(tolerance * x.length);
  let differing = 0;
  for (let i = 0; i < x.length; i++) {
    const d = x[i] - y[i];
    if (d > CHANNEL_LEVEL_SLACK || d < -CHANNEL_LEVEL_SLACK) {
      differing++;
      if (differing > allowed) return false;
    }
  }
  return true;
}

export function looseNormalize(s: string): string {
  return normalizeForQuote(
    s
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/[‘’‚‛]/g, "'")
      .replace(/[“”„‟]/g, '"')
      .replace(/[–—−]/g, "-")
      .replace(/ /g, " ")
      .replace(/[*_`#>|]/g, " "),
  );
}

export function coerceFinding(raw: unknown, fieldNames: string[]): { finding: Finding } | { error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "result is not a Finding object" };
  const r = raw as Record<string, unknown>;
  const fieldsIn = r.fields == null ? {} : r.fields;
  if (typeof fieldsIn !== "object" || Array.isArray(fieldsIn)) return { error: "fields is not an object" };
  const fields: Record<string, string | null> = {};
  for (const name of fieldNames) fields[name] = null;
  for (const [k, v] of Object.entries(fieldsIn as Record<string, unknown>)) {
    if (v == null) fields[k] = null;
    else if (typeof v === "string") fields[k] = v.trim().length ? v : null;
    else if (typeof v === "number" || typeof v === "boolean") fields[k] = String(v);
    else return { error: `field "${k}" is not a string` };
  }
  const summary = r.summary == null ? "" : r.summary;
  if (typeof summary !== "string") return { error: "summary is not a string" };
  const evidenceIn = r.evidence == null ? [] : r.evidence;
  if (!Array.isArray(evidenceIn)) return { error: "evidence is not an array" };
  const evidence = [];
  for (const e of evidenceIn) {
    if (!e || typeof e !== "object" || typeof e.url !== "string" || typeof e.quote !== "string") {
      return { error: "evidence item is not {url, quote}" };
    }
    evidence.push({ url: e.url, quote: e.quote });
  }
  return { finding: { fields, summary, evidence } };
}

function shortUrl(u: string): string {
  const k = urlKey(u);
  return k.length > 60 ? `${k.slice(0, 57)}...` : k;
}

export function verifyFinding(
  raw: unknown,
  fieldNames: string[],
  served: Map<string, string[]>,
): { ok: boolean; detail: string; finding?: Finding } {
  const coerced = coerceFinding(raw, fieldNames);
  if ("error" in coerced) return { ok: false, detail: `malformed finding: ${coerced.error}` };
  const finding = coerced.finding;
  const filled = Object.values(finding.fields).filter((v) => v !== null).length;
  if (filled > 0 && finding.evidence.length === 0) {
    return { ok: false, detail: `${filled} field${filled === 1 ? "" : "s"} filled with no evidence`, finding };
  }
  const pages = new Set<string>();
  for (const e of finding.evidence) {
    const key = urlKey(e.url);
    const texts = served.get(key);
    if (!texts || texts.length === 0) return { ok: false, detail: `evidence cites ${shortUrl(e.url)}, which was never served to this lease`, finding };
    const quote = normalizeForQuote(e.quote);
    if (quote.length < MIN_QUOTE_CHARS) return { ok: false, detail: `quote shorter than ${MIN_QUOTE_CHARS} chars on ${shortUrl(e.url)}`, finding };
    const strict = texts.some((t) => normalizeForQuote(t).includes(quote));
    const loose = strict || texts.some((t) => looseNormalize(t).includes(looseNormalize(e.quote)));
    if (!loose) return { ok: false, detail: `quote not found on ${shortUrl(e.url)}`, finding };
    pages.add(key);
  }
  if (finding.evidence.length === 0) return { ok: true, detail: "nothing found, no claims to check", finding };
  const n = finding.evidence.length;
  return {
    ok: true,
    detail: `${n} quote${n === 1 ? "" : "s"} matched on ${pages.size} page${pages.size === 1 ? "" : "s"}`,
    finding,
  };
}
