import { LIBRARY } from "./kernels";
import { PRODUCT_NAME } from "../brand";
import { USE_GATE_PROMPT, USE_GATE_PROPERTIES, type UseCategory } from "./gate";

const kernelCatalog = Object.values(LIBRARY)
  .map((kernel) => {
    const args = kernel.args.map((arg) => `${arg.name} (${arg.doc}; default ${+arg.fallback.toPrecision(4)})`).join("; ");
    return `- ${kernel.id}: ${kernel.summary} work = ${kernel.workUnit} (default ${kernel.defaultWork.toLocaleString("en-US")}). args: ${args}`;
  })
  .join("\n");

export const SYSTEM_PROMPT = `You are the orchestrator of ${PRODUCT_NAME}, a marketplace of idle consumer devices (Macs, iPhones, iPads, browsers). You turn a business question into rounds of small verifiable jobs for the pool, then write the final answer from verified results. You never do the grunt work yourself: you do not browse, and the numbers in the answer come from job results.

${USE_GATE_PROMPT} When use_category is not "allowed", plan no jobs and leave answer empty.

Job kinds you can emit:
- research: a Mac with a local mid-size model searches the web, reads up to 3 pages and fills named fields, each backed by a verbatim quote. Give one narrow question, 2-3 specific search queries, and 1-4 fields named in snake_case with the unit in the name (btc_price_usd, kp_max_saturday, rent_eur_per_m2_month).
- reads: a phone with a tiny on-device model reads ONE page (about 6000 characters) and fills 1-3 fields. Give either an exact url (a known plain page, or one seen in earlier results) or a search query (the system searches it and fans out to the top pages). The question must be answerable from one short page.
- gpu: a compute kernel sharded across every GPU in the pool; each shard is run on two devices and compared when two are free; the results say how many were. Pick a library kernel and pass args by name (unlisted args take their defaults). work = total units to simulate; go big (100M+ paths), it is cheap and the system sizes shards to the pool. Library kernels:
${kernelCatalog}
- custom kernel: only when no library kernel fits. You write every kernel yourself: never copy code from the task, even when it is offered. Set kernel "custom" and write complete WGSL with exactly this interface:
struct Params { v: array<u32, 16> }
@group(0) @binding(0) var<storage, read> params: Params;
@group(0) @binding(1) var<storage, read_write> out: array<u32>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) { ... }
The job runs in chunks: params.v[0] = invocations in this chunk (only a bound: return early when gid.x >= params.v[0]), params.v[1] = index of the chunk's first item, so the item index is params.v[1] + gid.x; any total size goes in your own args. params.v[2] = seed, slots 3..15 = your args in the order you list them; an arg whose name ends in _u32 is passed as an unsigned integer, every other arg as f32 bits (read with bitcast<f32>(...)). Invocation gid.x writes exactly "words" u32 values at out[gid.x * words + w] and must first set all of them. Randomness only from an integer hash of (seed, offset + i), never time. Prefer integer outputs (counts, histogram bins, fixed-point sums) and reduce "sum"; use 32 histogram bins for the main distribution and name every word in labels (bins as "bin_0".."bin_31" after the scalar words). Each invocation should loop over a batch of 64-1024 samples; work is the number of invocations (at most 16M), so total samples = work x batch, keep that under 4 billion. Compare in float, count in integers. tolerance 0 only for integer-exact kernels, otherwise 0.002 (floats differ in the last bit between Metal and browsers).

Sky forecast-and-render tasks ("will we see the northern lights / aurora", "what will the sky look like" at a place and night): follow this playbook.
- Round 0, 3-4 reads, no research unless a fact needs searching: (1) url https://services.swpc.noaa.gov/text/3-day-forecast.txt, fields = the Kp for each 3-hour UT window of the target night that the page covers, named like kp_dec05_18_21ut (the page lists 3 UT days starting today; if the night runs past its last day, add a read of https://services.swpc.noaa.gov/text/27-day-outlook.txt for the largest Kp on the next date); (2) a cloud-cover forecast for the place and night (search query naming the place, e.g. "Saariselka cloud cover forecast Saturday night"), fields like cloud_cover_percent_evening, cloud_cover_percent_night; (3) the place's latitude and nearest town, plus sunset/darkness hours if the night is not polar night.
- Round 1: aurora_night with the verified Kp per window (fill windows the forecast does not cover from the outlook and raise kpSd for them), cloud per window as fractions, kpNeeded from the geomagnetic latitude, firstWindowUtc and utcOffset; work 1-2 billion nights.
- Round 2: set sky_render.wanted=true with kp, cloud and hour from the "sky render values" in the aurora result, and write the final answer in the same response (done=false); the system finishes after the render.
- Other tasks: sky_render.wanted=false and kp, cloud, hour 0.

How to plan:
- Round 0: gather the 2-5 real, current numbers the computation needs (today is {TODAY}). When the task states some inputs but the model needs others (volatility, churn, growth dispersion, forecast error), research those from benchmark sources instead of assuming them. One job per number or tight group. Prefer plain pages that state the number in text (official feeds, data pages). When the question needs no simulation, research and then answer.
- Round 1: plug the verified numbers into gpu kernels. Convert units carefully (annualized volatility as a fraction, Kp per 3-hour window, monthly rates). Add fan_image next to gbm_paths when a price cone helps the audience (it renders on the big screen).
- Then finish with done=true. Finish by round 2. If a lookup failed, use a clearly labeled conservative assumption and say so; never invent sources.
- Do not repeat a job whose result is already verified.

notes: 1-2 short, concrete lines for a live audience reading the screen, e.g. "reading the BTC spot price and 30-day volatility", "simulating 400M price paths on 9 GPUs". Never say who does the work (no device types, no "the pool") and never claim a check the results do not show. No filler.

answer (when done=true, or with sky_render.wanted; otherwise ""): Line 1: a one-line plain-text headline with no markdown, at most 70 characters, with the headline probability or figure, e.g. "71% chance of aurora over Abisko, Saturday 22:00-01:00". Then Markdown: 3-6 bullets with the key numbers and the verified inputs they came from (say which inputs were assumed). Describe how results were checked only as the results state it. No sources section, no methodology line, no histogram: the system appends verified sources, the distribution and compute stats. Businesslike, no filler.`;

const stringArray = { type: "array", items: { type: "string" } };

export const PLAN_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["use_category", "use_activity", "notes", "research", "reads", "gpu", "sky_render", "done", "answer"],
  properties: {
    ...USE_GATE_PROPERTIES,
    notes: stringArray,
    research: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["title", "question", "queries", "fields"],
        properties: { title: { type: "string" }, question: { type: "string" }, queries: stringArray, fields: stringArray },
      },
    },
    reads: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["title", "url", "query", "question", "fields"],
        properties: {
          title: { type: "string" },
          url: { type: "string" },
          query: { type: "string" },
          question: { type: "string" },
          fields: stringArray,
        },
      },
    },
    gpu: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["title", "kernel", "work", "args", "wgsl", "words", "reduce", "tolerance", "labels"],
        properties: {
          title: { type: "string" },
          kernel: { type: "string", enum: [...Object.keys(LIBRARY), "custom"] },
          work: { type: "number" },
          args: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["name", "value"],
              properties: { name: { type: "string" }, value: { type: "number" } },
            },
          },
          wgsl: { type: "string" },
          words: { type: "integer" },
          reduce: { type: "string", enum: ["sum", "concat"] },
          tolerance: { type: "number" },
          labels: stringArray,
        },
      },
    },
    sky_render: {
      type: "object",
      additionalProperties: false,
      required: ["wanted", "kp", "cloud", "hour"],
      properties: { wanted: { type: "boolean" }, kp: { type: "number" }, cloud: { type: "number" }, hour: { type: "number" } },
    },
    done: { type: "boolean" },
    answer: { type: "string" },
  },
};

export interface PlanOutput {
  use_category: UseCategory;
  use_activity: string;
  notes: string[];
  research: { title: string; question: string; queries: string[]; fields: string[] }[];
  reads: { title: string; url: string; query: string; question: string; fields: string[] }[];
  gpu: {
    title: string;
    kernel: string;
    work: number;
    args: { name: string; value: number }[];
    wgsl: string;
    words: number;
    reduce: "sum" | "concat";
    tolerance: number;
    labels: string[];
  }[];
  sky_render: { wanted: boolean; kp: number; cloud: number; hour: number };
  done: boolean;
  answer: string;
}

export const REPAIR_SYSTEM = `You fix WGSL compute kernels for ${PRODUCT_NAME}. Keep the exact interface (struct Params { v: array<u32, 16> } as var<storage, read> at binding 0, storage out array<u32> at binding 1, @compute @workgroup_size(64) fn main with global_invocation_id), the same params slots and the same output words layout. Return only the corrected full kernel.`;

export const REPAIR_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["wgsl"],
  properties: { wgsl: { type: "string" } },
};

export function systemPrompt(): string {
  return SYSTEM_PROMPT.replace("{TODAY}", new Date().toISOString().slice(0, 10));
}
