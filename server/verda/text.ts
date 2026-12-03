import { normalizeForQuote } from "../../shared/protocol";

export const MIN_QUOTE_CHARS = 20;
export const MAX_QUOTE_CHARS = 320;

export const STOPWORDS = new Set([
  "a", "an", "the", "and", "or", "of", "to", "in", "on", "for", "by", "with", "at", "from", "as", "is", "are",
  "was", "were", "be", "been", "it", "its", "this", "that", "these", "those", "what", "which", "who", "whom",
  "how", "does", "do", "did", "much", "many", "per", "about", "into", "than", "their", "there", "they", "we",
  "you", "your", "our", "us", "i", "me", "my", "has", "have", "had", "will", "would", "can", "could", "should",
  "not", "no", "yes", "if", "then", "so", "such", "any", "all", "each", "also", "more", "most", "other", "some",
]);

const UNIT_WORDS = new Set([
  "million", "billion", "thousand", "trillion", "usd", "eur", "gbp", "dollar", "dollars", "euro", "euros", "m", "b",
  "k", "bn", "mn", "per", "hour", "hr", "h", "month", "year", "approximately", "about", "around", "over", "roughly",
  "us", "the", "a", "an", "and", "of", "in", "for", "on", "at", "to", "by", "with",
]);

export function words(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

export function stem(word: string): string {
  if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

export function fieldWords(field: string): string[] {
  return words(field.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]/g, " "));
}

export function queryTerms(question: string, fields: string[]): Map<string, number> {
  const terms = new Map<string, number>();
  for (const w of [...words(question), ...fields.flatMap(fieldWords)]) {
    if (STOPWORDS.has(w) || w.length < 2) continue;
    terms.set(stem(w), 1);
  }
  return terms;
}

export function stripMarkup(text: string): string {
  return text
    .replace(/!\[[^\]\n]{0,300}\]\([^)\n]{0,600}\)/g, " ")
    .replace(/\[([^\]\n]{0,300})\]\([^)\n]{0,600}\)/g, "$1")
    .replace(/https?:\/\/[^\s)]+/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n");
}

function chunks(text: string, target = 700, max = 1100): string[] {
  const out: string[] = [];
  let current = "";
  for (const block of text.split(/\n\s*\n/)) {
    const piece = block.trim();
    if (!piece) continue;
    if (piece.length > max) {
      if (current) out.push(current);
      current = "";
      for (let i = 0; i < piece.length; i += target) out.push(piece.slice(i, i + target));
      continue;
    }
    if (current.length + piece.length + 2 > target && current) {
      out.push(current);
      current = piece;
    } else current = current ? `${current}\n\n${piece}` : piece;
  }
  if (current) out.push(current);
  return out;
}

export function selectPassages(text: string, question: string, fields: string[], budgetChars: number): string {
  const readable = stripMarkup(text);
  if (readable.length <= budgetChars) return readable.trim();
  const terms = queryTerms(question, fields);
  const parts = chunks(readable).map((chunk, order) => {
    const ws = words(chunk).map(stem);
    const set = new Set(ws);
    let hits = 0;
    for (const t of terms.keys()) if (set.has(t)) hits++;
    const numbers = (chunk.match(/\d/g) ?? []).length;
    const linkiness = (chunk.match(/[|*#]/g) ?? []).length / Math.max(1, chunk.length);
    const score = hits / Math.max(1, terms.size) + Math.min(0.3, numbers / 200) - linkiness * 5 + (order === 0 ? 0.15 : 0);
    return { chunk, order, score };
  });
  const picked: typeof parts = [];
  let used = 0;
  for (const p of [...parts].sort((a, b) => b.score - a.score)) {
    if (used + p.chunk.length > budgetChars) continue;
    picked.push(p);
    used += p.chunk.length + 2;
  }
  return picked
    .sort((a, b) => a.order - b.order)
    .map((p) => p.chunk)
    .join("\n\n");
}

function numberKeys(text: string): string[] {
  const keys: string[] = [];
  for (const m of text.matchAll(/\d+(?:[.,]\d+)*/g)) {
    let key = m[0].replace(/[.,]/g, "");
    key = key.replace(/0+$/, "") || "0";
    key = key.replace(/^0+(?=\d)/, "");
    keys.push(key);
  }
  return keys;
}

export class ValueSignature {
  readonly numbers: string[];
  readonly words: string[];

  constructor(value: string) {
    this.numbers = numberKeys(value);
    this.words = words(value)
      .filter((w) => !/\d/.test(w) && !UNIT_WORDS.has(w) && w.length > 1)
      .map(stem);
  }

  get empty(): boolean {
    return this.numbers.length === 0 && this.words.length === 0;
  }

  support(span: string): number {
    if (this.empty) return 0;
    const spanNumbers = new Set(numberKeys(span));
    const spanWords = new Set(words(span).map(stem));
    const numberHits = this.numbers.filter((n) => spanNumbers.has(n)).length;
    const wordHits = this.words.filter((w) => spanWords.has(w)).length;
    const wordCoverage = this.words.length ? wordHits / this.words.length : 0;
    if (this.numbers.length === 0) return wordCoverage;
    if (numberHits === 0) return 0;
    const numberCoverage = numberHits / this.numbers.length;
    return this.words.length === 0 ? numberCoverage : 0.75 * numberCoverage + 0.25 * wordCoverage;
  }
}

interface LooseIndex {
  chars: string[];
  origins: number[];
}

function looseIndex(source: string): LooseIndex {
  const keep = new Array<boolean>(source.length).fill(true);
  for (const m of source.matchAll(/!\[[^\]\n]{0,300}\]\([^)\n]{0,600}\)/g)) {
    for (let i = m.index; i < m.index + m[0].length; i++) keep[i] = false;
  }
  for (const m of source.matchAll(/\[([^\]\n]{0,300})\]\([^)\n]{0,600}\)/g)) {
    keep[m.index] = false;
    for (let i = m.index + 1 + m[1].length; i < m.index + m[0].length; i++) keep[i] = false;
  }
  for (const m of source.matchAll(/https?:\/\/[^\s)]+/g)) {
    for (let i = m.index; i < m.index + m[0].length; i++) keep[i] = false;
  }
  const chars: string[] = [];
  const origins: number[] = [];
  for (let i = 0; i < source.length; i++) {
    if (!keep[i]) continue;
    const c = source[i];
    if (/\s/.test(c)) {
      if (chars.length && chars[chars.length - 1] !== " ") {
        chars.push(" ");
        origins.push(i);
      }
      continue;
    }
    if ("*_`#>|\\".includes(c)) continue;
    let mapped = c;
    if ("‘’‚‛".includes(c)) mapped = "'";
    else if ("“”„‟".includes(c)) mapped = '"';
    else if ("–—−".includes(c)) mapped = "-";
    else mapped = c.toLowerCase();
    for (const piece of mapped) {
      chars.push(piece);
      origins.push(i);
    }
  }
  while (chars.length && chars[chars.length - 1] === " ") {
    chars.pop();
    origins.pop();
  }
  return { chars, origins };
}

export function sentenceSpans(text: string): [number, number][] {
  const spans: [number, number][] = [];
  const re = /(?:[^.!?\n]|[.!?]+(?=[^\s.!?]))+(?:[.!?]+(?=\s|$))?/g;
  for (const m of text.matchAll(re)) {
    let start = m.index;
    let end = m.index + m[0].length;
    while (start < end && /\s/.test(text[start])) start++;
    while (end > start && /\s/.test(text[end - 1])) end--;
    if (end > start) spans.push([start, end]);
  }
  return spans;
}

export class PageText {
  readonly url: string;
  readonly text: string;
  readonly normalized: string;
  private loose?: LooseIndex;
  private sentences?: [number, number][];

  constructor(url: string, text: string) {
    this.url = url;
    this.text = text;
    this.normalized = normalizeForQuote(text);
  }

  contains(quote: string): boolean {
    const needle = normalizeForQuote(quote);
    return needle.length >= MIN_QUOTE_CHARS && this.normalized.includes(needle);
  }

  private candidates(quote: string): string[] {
    const trimmed = quote.trim().replace(/^["“”']+|["“”']+$/g, "").trim();
    const out = [trimmed];
    const pieces = trimmed
      .split(/\.\.\.|…/)
      .map((p) => p.trim())
      .filter((p) => p.length >= MIN_QUOTE_CHARS)
      .sort((a, b) => b.length - a.length);
    if (pieces.length > 1 || (pieces[0] && pieces[0] !== trimmed)) out.push(...pieces);
    if (trimmed.endsWith(".")) out.push(trimmed.slice(0, -1));
    return out;
  }

  locateLoosely(quote: string): string | null {
    this.loose ??= looseIndex(this.text);
    const needle = looseIndex(quote).chars.join("");
    if (needle.length < 12) return null;
    const hay = this.loose.chars.join("");
    const at = hay.indexOf(needle);
    if (at < 0) return null;
    let lower = this.loose.origins[at];
    const upper = this.loose.origins[at + needle.length - 1] + 1;
    if (lower > 0 && this.text[lower - 1] === "[") lower--;
    return this.text.slice(lower, upper).trim();
  }

  private widen(span: string): string {
    if (normalizeForQuote(span).length >= MIN_QUOTE_CHARS) return span;
    const at = this.text.indexOf(span);
    if (at < 0) return span;
    this.sentences ??= sentenceSpans(this.text);
    const host = this.sentences.find(([s, e]) => s <= at && e >= at + span.length);
    return host ? this.text.slice(host[0], host[1]) : span;
  }

  repair(quote: string | null, value: string): { quote: string; strength: number } | null {
    const signature = new ValueSignature(value);
    let unsupported: { quote: string; strength: number } | null = null;
    if (quote && quote.trim()) {
      for (const candidate of this.candidates(quote)) {
        let found: string | null = null;
        if (this.contains(candidate)) found = candidate.trim();
        else {
          const located = this.locateLoosely(candidate);
          if (located) {
            const widened = this.widen(located);
            if (this.contains(widened)) found = widened;
          }
        }
        if (!found || found.length > MAX_QUOTE_CHARS * 2) continue;
        const support = signature.support(found);
        if (support > 0 || signature.empty) return { quote: found, strength: 1 + support };
        unsupported ??= { quote: found, strength: 0.25 };
      }
    }
    return this.snap(signature, quote) ?? unsupported;
  }

  private snap(signature: ValueSignature, hint: string | null): { quote: string; strength: number } | null {
    if (signature.empty) return null;
    this.sentences ??= sentenceSpans(this.text);
    const hintWords = new Set(words(hint ?? "").map(stem));
    let best: { quote: string; support: number; score: number } | null = null;
    for (const [s, e] of this.sentences) {
      let span = this.text.slice(s, e);
      if (span.length > MAX_QUOTE_CHARS) {
        const windowed = this.window(span, signature);
        if (!windowed) continue;
        span = windowed;
      }
      if (normalizeForQuote(span).length < MIN_QUOTE_CHARS) continue;
      const support = signature.support(span);
      if (support < 0.5 || !this.contains(span)) continue;
      const spanWords = new Set(words(stripMarkup(span)).map(stem));
      let overlap = 0;
      if (hintWords.size) {
        let hits = 0;
        for (const w of hintWords) if (spanWords.has(w)) hits++;
        overlap = hits / hintWords.size;
      }
      const score = support * 2 + overlap + 0.3 / (1 + span.length / 300);
      if (!best || score > best.score) best = { quote: span, support, score };
    }
    return best ? { quote: best.quote, strength: best.support } : null;
  }

  private window(span: string, signature: ValueSignature): string | null {
    const lowered = span.toLowerCase();
    let anchor = -1;
    for (const key of [...signature.numbers, ...signature.words]) {
      anchor = lowered.indexOf(key);
      if (anchor >= 0) break;
    }
    if (anchor < 0) return null;
    let lower = Math.max(0, anchor - 140);
    let upper = Math.min(span.length, anchor + 160);
    while (lower > 0 && !/\s/.test(span[lower - 1])) lower--;
    while (upper < span.length && !/\s/.test(span[upper])) upper++;
    const piece = span.slice(lower, upper).trim();
    return piece.length >= MIN_QUOTE_CHARS ? piece : null;
  }
}

export function clipSummary(text: string, limit = 3, maxChars = 480): string {
  const trimmed = (text ?? "").trim();
  const spans = sentenceSpans(trimmed).slice(0, limit);
  let out = spans.map(([s, e]) => trimmed.slice(s, e)).join(" ");
  if (out.length > maxChars) out = out.slice(0, maxChars).trim();
  return out;
}

export function hostOf(raw: string): string {
  try {
    return new URL(raw).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return raw.toLowerCase();
  }
}

export function shortUrl(raw: string): string {
  try {
    const u = new URL(raw);
    let label = u.hostname.replace(/^www\./, "");
    if (u.pathname.length > 1) label += u.pathname.length > 32 ? `${u.pathname.slice(0, 31)}…` : u.pathname;
    return label;
  } catch {
    return raw;
  }
}
