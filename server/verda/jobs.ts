import type { Evidence, Finding, ReadPayload, ResearchPayload, WebPage, WebResult } from "../../shared/protocol";
import { normalizeForQuote } from "../../shared/protocol";
import { urlKey } from "../keenable";
import type { VerdaInference } from "./inference";
import { clipSummary, hostOf, PageText, queryTerms, selectPassages, shortUrl, stem, words } from "./text";
import type { CloudJobContext } from "./types";

const PASSAGE_BUDGET_CHARS = 6_000;
const RESEARCH_FETCH_CHARS = 12_000;
const MAX_QUERIES = 3;
const MAX_PAGES = 4;
const RESEARCH_FETCH_WAIT_MS = 4_000;

function withinMs<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} took longer than ${ms}ms`)), ms);
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

export interface Usage {
  tokensIn: number;
  tokensOut: number;
  costMicros: number;
  llmCalls: number;
  webRequests: number;
  hedges: number;
  retries: number;
  models: Set<string>;
}

interface Claim {
  value: string;
  quote: string;
  url: string;
  strength: number;
  rank: number;
}

interface Reading {
  url: string;
  claims: Map<string, Claim>;
  summary: string;
}

const EXTRACTION_SYSTEM =
  "You extract facts from one web page. Use only the page text. A quote must be copied exactly, character for character, " +
  "from the page text. If the page does not state a field, set its value and quote to empty strings. Reply with compact JSON.";

function extractionSchema(fields: string[]): Record<string, unknown> {
  const fieldProps: Record<string, unknown> = {};
  for (const f of fields) {
    fieldProps[f] = {
      type: "object",
      properties: { value: { type: "string" }, quote: { type: "string" } },
      required: ["value", "quote"],
      additionalProperties: false,
    };
  }
  return {
    type: "object",
    properties: {
      fields: { type: "object", properties: fieldProps, required: fields, additionalProperties: false },
      summary: { type: "string" },
    },
    required: ["fields", "summary"],
    additionalProperties: false,
  };
}

function extractionPrompt(question: string, fields: string[], title: string, url: string, passages: string): string {
  return [
    `Question: ${question}`,
    "Fields:",
    ...(fields.length ? fields.map((f) => `- ${f}`) : ["(none)"]),
    `Page title: ${title}`,
    `Page URL: ${url}`,
    "Page text:",
    '"""',
    passages,
    '"""',
    'For every field give "value" (short, as stated on the page) and "quote" (one sentence copied exactly from the page text that contains the value, under 30 words). Then "summary": one sentence answering the question from this page, under 40 words.',
  ].join("\n");
}

const EMPTY_VALUES = new Set(["", "null", "none", "n/a", "unknown", "not stated", "not found", "not mentioned"]);

function cleanValue(raw: unknown): string | null {
  if (typeof raw === "number" || typeof raw === "boolean") return String(raw);
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return EMPTY_VALUES.has(trimmed.toLowerCase()) ? null : trimmed;
}

const NUMERIC_FIELD_WORDS = new Set([
  "usd", "eur", "gbp", "price", "pricing", "cost", "revenue", "amount", "count", "number", "employees", "valuation",
  "rate", "percent", "percentage", "size", "total", "raised", "funding", "speed", "hourly", "fee", "salary", "budget",
]);

function splitField(field: string): string[] {
  return words(field.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]/g, " "));
}

function fieldAccepts(field: string, value: string): boolean {
  const ws = splitField(field);
  if (ws[ws.length - 1] === "year" || ws.includes("founded")) return /(^|[^0-9])(1[5-9]\d\d|20\d\d)([^0-9]|$)/.test(value);
  if (ws.some((w) => NUMERIC_FIELD_WORDS.has(w))) return /\d/.test(value);
  return true;
}

function relevance(field: string, quote: string): number {
  const primary = splitField(field).filter((w) => w.length > 1);
  if (!primary.length) return 0;
  const quoteWords = new Set(words(quote).map(stem));
  return primary.filter((w) => quoteWords.has(stem(w))).length / primary.length;
}

async function readPage(
  llm: VerdaInference,
  usage: Usage,
  page: WebPage,
  citeUrl: string,
  question: string,
  fields: string[],
  rank: number,
  signal: AbortSignal,
): Promise<Reading> {
  const evidence = new PageText(citeUrl, page.text);
  const passages = selectPassages(page.text, question, fields, PASSAGE_BUDGET_CHARS);
  const reply = await llm.chat({
    system: EXTRACTION_SYSTEM,
    user: extractionPrompt(question, fields, page.title, citeUrl, passages),
    schema: { name: "page_facts", schema: extractionSchema(fields) },
    maxTokens: Math.min(480, 90 + 75 * Math.max(1, fields.length)),
    signal,
  });
  usage.tokensIn += reply.tokensIn;
  usage.tokensOut += reply.tokensOut;
  usage.costMicros += reply.costMicros;
  usage.llmCalls++;
  usage.hedges += reply.hedges;
  usage.retries += reply.retries;
  usage.models.add(reply.model);
  const draft = (reply.json ?? {}) as { fields?: Record<string, unknown>; summary?: unknown };
  const container = (draft.fields && typeof draft.fields === "object" ? draft.fields : draft) as Record<string, unknown>;
  const claims = new Map<string, Claim>();
  for (const name of fields) {
    const raw = container[name] ?? container[name.toLowerCase()];
    let value: string | null = null;
    let quote: string | null = null;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      value = cleanValue((raw as Record<string, unknown>).value);
      quote = cleanValue((raw as Record<string, unknown>).quote);
    } else value = cleanValue(raw);
    if (!value || !fieldAccepts(name, value)) continue;
    const supported = evidence.repair(quote, value);
    if (!supported) continue;
    claims.set(name, {
      value,
      quote: supported.quote,
      url: citeUrl,
      strength: supported.strength + 0.5 * relevance(name, supported.quote),
      rank,
    });
  }
  return { url: citeUrl, claims, summary: clipSummary(typeof draft.summary === "string" ? draft.summary : "") };
}

function evidenceFor(claims: Claim[]): Evidence[] {
  const seen = new Set<string>();
  const out: Evidence[] = [];
  for (const c of claims) {
    const key = `${c.url}\u0001${normalizeForQuote(c.quote)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ url: c.url, quote: c.quote });
  }
  return out;
}

function findingFrom(fields: string[], claims: Map<string, Claim>, evidence: Evidence[], summary: string): Finding {
  const values: Record<string, string | null> = {};
  for (const name of fields) values[name] = claims.get(name)?.value ?? null;
  return { fields: values, summary, evidence };
}

export function newUsage(): Usage {
  return { tokensIn: 0, tokensOut: 0, costMicros: 0, llmCalls: 0, webRequests: 0, hedges: 0, retries: 0, models: new Set() };
}

export async function runRead(llm: VerdaInference, p: ReadPayload, ctx: CloudJobContext, usage: Usage): Promise<Finding> {
  const fields = p.fields ?? [];
  ctx.progress(`reading ${shortUrl(p.url)}`);
  usage.webRequests++;
  const page = await ctx.fetch(p.url, Math.max(200, p.maxChars));
  if (!page.text.trim()) return findingFrom(fields, new Map(), [], "The page returned no readable text.");
  const reading = await readPage(llm, usage, page, p.url, p.question ?? "", fields, 0, ctx.signal);
  for (const name of fields) if (reading.claims.has(name)) ctx.progress(`found ${name}`);
  const ordered = fields.map((f) => reading.claims.get(f)).filter((c): c is Claim => !!c);
  return findingFrom(fields, reading.claims, evidenceFor(ordered), reading.summary);
}

interface Candidate {
  result: WebResult;
  score: number;
  firstSeen: number;
}

const LOW_VALUE_HOSTS = new Set(["youtube.com", "reddit.com", "x.com", "twitter.com", "facebook.com", "linkedin.com", "instagram.com"]);

function mergeCandidates(results: [number, number, WebResult][], into: Map<string, Candidate>, question: string, fields: string[]) {
  const terms = queryTerms(question, fields);
  for (const [queryIndex, rank, result] of results) {
    if (!/^https?:\/\//i.test(result.url)) continue;
    const key = urlKey(result.url);
    const ws = new Set(words(`${result.title} ${result.snippet}`).map(stem));
    let overlap = 0;
    if (terms.size) {
      let hits = 0;
      for (const t of terms.keys()) if (ws.has(t)) hits++;
      overlap = hits / terms.size;
    }
    const order = queryIndex * 10 + rank;
    const gain = 1 / (rank + 1);
    const existing = into.get(key);
    if (existing) {
      existing.score += gain;
      existing.firstSeen = Math.min(existing.firstSeen, order);
      continue;
    }
    let penalty = 0;
    if (result.url.toLowerCase().endsWith(".pdf")) penalty += 0.4;
    if (LOW_VALUE_HOSTS.has(hostOf(result.url))) penalty += 0.6;
    into.set(key, { result, score: gain + overlap * 1.5 - penalty, firstSeen: order });
  }
}

function pickCandidates(candidates: Candidate[], count: number): Candidate[] {
  const sorted = [...candidates].sort((a, b) => (a.score === b.score ? a.firstSeen - b.firstSeen : b.score - a.score));
  const picked: Candidate[] = [];
  const hosts = new Set<string>();
  for (const c of sorted) {
    if (picked.length >= count) break;
    const host = hostOf(c.result.url);
    if (hosts.has(host)) continue;
    hosts.add(host);
    picked.push(c);
  }
  for (const c of sorted) {
    if (picked.length >= count) break;
    if (!picked.includes(c)) picked.push(c);
  }
  return picked;
}

async function searchAll(queries: string[], ctx: CloudJobContext, usage: Usage) {
  for (const q of queries) ctx.progress(`searching: ${q}`);
  usage.webRequests += queries.length;
  const outcomes = await Promise.allSettled(queries.map((q) => withinMs(ctx.search(q, 6), RESEARCH_FETCH_WAIT_MS, `search "${q}"`)));
  const results: [number, number, WebResult][] = [];
  let firstError: unknown = null;
  outcomes.forEach((o, qi) => {
    if (o.status === "fulfilled") o.value.forEach((r, rank) => results.push([qi, rank, r]));
    else firstError ??= o.reason;
  });
  return { results, firstError };
}

export async function runResearch(llm: VerdaInference, p: ResearchPayload, ctx: CloudJobContext, usage: Usage): Promise<Finding> {
  const fields = p.fields ?? [];
  const wanted = Math.max(1, Math.min(p.maxPages || 1, MAX_PAGES));
  let queries = (p.queries ?? []).map((q) => q.trim()).filter(Boolean);
  if (!queries.length) queries = [p.question];
  queries = queries.slice(0, MAX_QUERIES);
  const candidates = new Map<string, Candidate>();
  const first = await searchAll(queries, ctx, usage);
  mergeCandidates(first.results, candidates, p.question, fields);
  if (candidates.size < wanted + 1 && !queries.some((q) => q.toLowerCase() === p.question.trim().toLowerCase())) {
    const more = await searchAll([p.question.trim()], ctx, usage);
    mergeCandidates(
      more.results.map(([, rank, r]) => [MAX_QUERIES, rank, r]),
      candidates,
      p.question,
      fields,
    );
  }
  const picked = pickCandidates([...candidates.values()], wanted);
  if (!picked.length) {
    if (first.firstError) throw first.firstError;
    return findingFrom(fields, new Map(), [], "Search returned no pages to read.");
  }
  usage.webRequests += picked.length;
  const enough = new AbortController();
  const signal = AbortSignal.any([ctx.signal, enough.signal]);
  const readOne = async (c: Candidate, rank: number): Promise<Reading | null> => {
    const url = c.result.url;
    let page: WebPage;
    try {
      ctx.progress(`reading ${shortUrl(url)}`);
      page = await withinMs(ctx.fetch(url, RESEARCH_FETCH_CHARS), RESEARCH_FETCH_WAIT_MS, `fetch of ${hostOf(url)}`);
    } catch {
      if (c.result.snippet.length < 40) return null;
      page = { url, title: c.result.title, text: c.result.snippet };
    }
    if (!page.text.trim() || signal.aborted) return null;
    try {
      return await readPage(llm, usage, page, url, p.question, fields, rank, signal);
    } catch (e) {
      if (!signal.aborted) ctx.progress(`could not read ${hostOf(url)}: ${String((e as Error)?.message ?? e).slice(0, 120)}`);
      return null;
    }
  };
  const read: Reading[] = [];
  await new Promise<void>((resolve) => {
    let pending = picked.length;
    const check = () => {
      const covered = fields.length > 0 && fields.every((f) => read.some((r) => r.claims.has(f)));
      if (pending === 0 || (covered && read.length >= Math.min(2, picked.length))) resolve();
    };
    picked.forEach((c, rank) => {
      readOne(c, rank)
        .then((r) => {
          if (r) read.push(r);
        })
        .finally(() => {
          pending--;
          check();
        });
    });
  });
  enough.abort(new Error("enough pages read"));
  if (ctx.signal.aborted) throw ctx.signal.reason ?? new Error("cancelled");
  read.sort((a, b) => picked.findIndex((c) => c.result.url === a.url) - picked.findIndex((c) => c.result.url === b.url));
  if (!read.length) throw new Error("no page could be read");
  const best = new Map<string, Claim>();
  const all: Claim[] = [];
  for (const r of read) {
    for (const name of fields) {
      const claim = r.claims.get(name);
      if (!claim) continue;
      all.push(claim);
      const current = best.get(name);
      if (!current || claim.strength > current.strength + 0.05 || (Math.abs(claim.strength - current.strength) <= 0.05 && claim.rank < current.rank)) {
        best.set(name, claim);
      }
    }
  }
  for (const name of fields) if (best.has(name)) ctx.progress(`found ${name}`);
  const chosen = fields.map((f) => best.get(f)).filter((c): c is Claim => !!c);
  const evidence = evidenceFor([...chosen, ...all]).slice(0, 10);
  return findingFrom(fields, best, evidence, composeSummary(read, chosen));
}

function composeSummary(read: Reading[], chosen: Claim[]): string {
  const support = new Map<string, number>();
  for (const c of chosen) support.set(c.url, (support.get(c.url) ?? 0) + c.strength);
  const ranked = read
    .filter((r) => r.summary)
    .sort((a, b) => (support.get(b.url) ?? 0) - (support.get(a.url) ?? 0));
  const lead = ranked[0];
  if (!lead) return "";
  const second = ranked[1];
  const text = second && (support.get(second.url) ?? 0) > 0 ? `${lead.summary} ${second.summary}` : lead.summary;
  return clipSummary(text);
}
