import {
  LIBRARY,
  IMAGE_WIDTH,
  IMAGE_HEIGHT,
  encodeArg,
  gbmHalfRange,
  pnlRange,
  interpretGbm,
  interpretPnl,
  interpretSweep,
  describeSweep,
} from "./kernels.ts";

declare const Deno: { exit(code: number): never; args: string[]; writeFileSync(path: string, data: Uint8Array): void };

const adapter = await (navigator as any).gpu.requestAdapter();
if (!adapter) {
  console.log("no WebGPU adapter");
  Deno.exit(1);
}
const device = await adapter.requestDevice();

async function compile(wgsl: string) {
  device.pushErrorScope("validation");
  const module = device.createShaderModule({ code: wgsl });
  const info = await module.getCompilationInfo();
  const pipeline = device.createComputePipeline({ layout: "auto", compute: { module, entryPoint: "main" } });
  const error = await device.popErrorScope();
  const messages = info.messages.filter((m: any) => m.type === "error").map((m: any) => m.message);
  if (error || messages.length) return { ok: false as const, error: error?.message ?? messages.join("\n") };
  return { ok: true as const, pipeline };
}

async function run(pipeline: any, params: number[], words: number): Promise<Uint32Array> {
  const n = params[0]!;
  const uniform = device.createBuffer({ size: 64, usage: 0x0080 | 0x0008 });
  device.queue.writeBuffer(uniform, 0, new Uint32Array(params));
  const size = Math.max(4, n * words * 4);
  const storage = device.createBuffer({ size, usage: 0x0080 | 0x0004 });
  const readback = device.createBuffer({ size, usage: 0x0001 | 0x0008 });
  const bind = device.createBindGroup({
    layout: pipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: uniform } },
      { binding: 1, resource: { buffer: storage } },
    ],
  });
  const encoder = device.createCommandEncoder();
  const pass = encoder.beginComputePass();
  pass.setPipeline(pipeline);
  pass.setBindGroup(0, bind);
  pass.dispatchWorkgroups(Math.ceil(n / 64));
  pass.end();
  encoder.copyBufferToBuffer(storage, 0, readback, 0, size);
  device.queue.submit([encoder.finish()]);
  await readback.mapAsync(1);
  const copy = new Uint32Array(readback.getMappedRange().slice(0));
  readback.unmap();
  return copy;
}

function sumWords(data: Uint32Array, n: number, words: number): number[] {
  const sums = new Array(words).fill(0);
  for (let i = 0; i < n; i++) for (let w = 0; w < words; w++) sums[w] += data[i * words + w]!;
  return sums;
}

function buildParams(kernelId: string, args: Record<string, number>, n: number, offset: number, seed: number, extra: Record<number, number>) {
  const kernel = LIBRARY[kernelId]!;
  const params = new Array(16).fill(0);
  params[0] = n;
  params[1] = offset;
  params[2] = seed;
  for (const spec of kernel.args) params[spec.slot] = encodeArg(spec.type, args[spec.name] ?? spec.fallback);
  for (const [slot, value] of Object.entries(extra)) params[Number(slot)] = value;
  return params;
}

let failures = 0;
for (const kernel of Object.values(LIBRARY)) {
  const result = await compile(kernel.wgsl);
  console.log(`${kernel.id}: ${result.ok ? "compiles" : "FAILS\n" + result.error}`);
  if (!result.ok) failures++;
}
if (failures) Deno.exit(1);

const gbm = await compile(LIBRARY.gbm_paths!.wgsl);
if (gbm.ok) {
  const args: Record<string, number> = { spot: 92000, drift: 0, vol: 0.5, steps: 90, stepYears: 1 / 365, upper: 150000, lower: 70000 };
  args.halfRange = gbmHalfRange(args.vol!, args.steps!, args.stepYears!);
  const n = 16384;
  const per = 64;
  const params = buildParams("gbm_paths", args, n, 0, 7, { 10: per, 11: encodeArg("f32", args.halfRange) });
  const started = performance.now();
  const first = await run(gbm.pipeline, params, 38);
  const ms = performance.now() - started;
  const second = await run(gbm.pipeline, params, 38);
  const same = first.every((v, i) => v === second[i]);
  console.log(`gbm_paths ${n * per} paths in ${ms.toFixed(0)} ms, rerun identical: ${same}`);
  console.log(interpretGbm(sumWords(first, n, 38), args));
  const s = args.vol!;
  const t = 90 / 365;
  const analyticEndAbove = 0.5 * (1 - erf((Math.log(150000 / 92000) + 0.5 * s * s * t) / (s * Math.sqrt(t)) / Math.SQRT2));
  console.log(`analytic P(end above 150000) = ${(100 * analyticEndAbove).toFixed(2)}%`);
}

function erf(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const a = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * a);
  const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-a * a);
  return sign * y;
}

const pnl = await compile(LIBRARY.pnl_mc!.wgsl);
if (pnl.ok) {
  const args: Record<string, number> = { unitsMean: 6000, unitsCv: 0.2, price: 9, priceSd: 0.5, unitCost: 2.8, unitCostSd: 0.2, fixed: 30000, fixedSd: 1500, capacity: 0 };
  const range = pnlRange(args);
  args.lo = range.lo;
  args.hi = range.hi;
  const n = 16384;
  const per = 64;
  const params = buildParams("pnl_mc", args, n, 0, 11, { 12: encodeArg("f32", range.lo), 13: encodeArg("f32", range.hi), 14: per });
  const data = await run(pnl.pipeline, params, 35);
  console.log(`pnl_mc expected mean ${6000 * (9 - 2.8) - 30000}`);
  console.log(interpretPnl(sumWords(data, n, 35), args));
}

const sweep = await compile(LIBRARY.price_sweep!.wgsl);
if (sweep.ok) {
  const args: Record<string, number> = { priceLo: 2, priceHi: 8, priceSteps: 100, capLo: 2000, capHi: 12000, capSteps: 50, demandAtRef: 8000, refPrice: 4.5, elasticity: 1.4, demandCv: 0.2, scenarios: 512, unitCost: 1.2, costPerCap: 0.6 };
  const n = args.priceSteps! * args.capSteps!;
  const params = buildParams("price_sweep", args, n, 0, 5, {});
  const data = await run(sweep.pipeline, params, 2);
  const top: { score: number; index: number; loss: number }[] = [];
  interpretSweep(data, 0, args, top);
  console.log(describeSweep(top, args, n));
}

const fan = await compile(LIBRARY.fan_image!.wgsl);
if (fan.ok) {
  const args: Record<string, number> = { spot: 92000, drift: 0, vol: 0.5, years: 90 / 365, priceLo: 40000, priceHi: 200000, barrier: 150000 };
  const n = IMAGE_WIDTH * IMAGE_HEIGHT;
  const params = buildParams("fan_image", args, n, 0, 1, { 3: IMAGE_WIDTH, 4: IMAGE_HEIGHT, 5: 0, 6: 0, 7: IMAGE_WIDTH, 15: encodeArg("f32", 1.0) });
  const data = await run(fan.pipeline, params, 1);
  const header = new TextEncoder().encode(`P6\n${IMAGE_WIDTH} ${IMAGE_HEIGHT}\n255\n`);
  const body = new Uint8Array(n * 3);
  for (let i = 0; i < n; i++) {
    body[i * 3] = data[i]! & 255;
    body[i * 3 + 1] = (data[i]! >>> 8) & 255;
    body[i * 3 + 2] = (data[i]! >>> 16) & 255;
  }
  const file = new Uint8Array(header.length + body.length);
  file.set(header);
  file.set(body, header.length);
  const target = Deno.args[0];
  if (target) {
    Deno.writeFileSync(target, file);
    console.log(`fan_image written to ${target}`);
  } else console.log(`fan_image rendered ${n} pixels`);
}
