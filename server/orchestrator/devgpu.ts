declare const Deno: {
  args: string[];
  exit(code: number): never;
  readTextFileSync(path: string): string;
  stdin: { readable: ReadableStream<Uint8Array> };
};

interface RunJob {
  key: string;
  wgsl: string;
  n: number;
  words: number;
  params: number[];
  reduce: "sum" | "concat";
}

const adapter = await (navigator as any).gpu.requestAdapter();
if (!adapter) {
  console.log(JSON.stringify({ ok: false, error: "no WebGPU adapter on this machine" }));
  Deno.exit(0);
}
const device = await adapter.requestDevice({
  requiredLimits: {
    maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize,
    maxBufferSize: adapter.limits.maxBufferSize,
  },
});

const pipelines = new Map<string, any>();

async function compile(wgsl: string): Promise<{ ok: true; pipeline: any } | { ok: false; error: string }> {
  const cached = pipelines.get(wgsl);
  if (cached) return { ok: true, pipeline: cached };
  device.pushErrorScope("validation");
  const module = device.createShaderModule({ code: wgsl });
  const info = await module.getCompilationInfo();
  const errors = info.messages.filter((m: any) => m.type === "error").map((m: any) => m.message);
  let pipeline: any = null;
  if (!errors.length) pipeline = device.createComputePipeline({ layout: "auto", compute: { module, entryPoint: "main" } });
  const scopeError = await device.popErrorScope();
  if (errors.length || scopeError) return { ok: false, error: (errors.join("\n") || scopeError?.message || "invalid kernel").trim() };
  pipelines.set(wgsl, pipeline);
  return { ok: true, pipeline };
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

async function run(job: RunJob) {
  const compiled = await compile(job.wgsl);
  if (!compiled.ok) return { ok: false, error: compiled.error };
  const uniform = device.createBuffer({ size: 64, usage: 0x0080 | 0x0008 });
  device.queue.writeBuffer(uniform, 0, new Uint32Array(job.params.map((v) => v >>> 0)));
  const size = Math.max(4, job.n * job.words * 4);
  const storage = device.createBuffer({ size, usage: 0x0080 | 0x0004 });
  const readback = device.createBuffer({ size, usage: 0x0001 | 0x0008 });
  const bind = device.createBindGroup({
    layout: compiled.pipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: uniform } },
      { binding: 1, resource: { buffer: storage } },
    ],
  });
  const started = performance.now();
  const encoder = device.createCommandEncoder();
  const pass = encoder.beginComputePass();
  pass.setPipeline(compiled.pipeline);
  pass.setBindGroup(0, bind);
  const groups = Math.ceil(job.n / 64);
  pass.dispatchWorkgroups(Math.min(groups, 65535), Math.ceil(groups / 65535));
  pass.end();
  encoder.copyBufferToBuffer(storage, 0, readback, 0, size);
  device.queue.submit([encoder.finish()]);
  await readback.mapAsync(1);
  const bytes = new Uint8Array(readback.getMappedRange().slice(0));
  readback.unmap();
  const ms = performance.now() - started;
  uniform.destroy();
  storage.destroy();
  readback.destroy();
  if (job.reduce === "concat") return { ok: true, ms, result: { b64: toBase64(bytes) } };
  const words = new Uint32Array(bytes.buffer);
  const sum = new Array(job.words).fill(0);
  for (let i = 0; i < job.n; i++) for (let w = 0; w < job.words; w++) sum[w] += words[i * job.words + w]!;
  return { ok: true, ms, result: { sum } };
}

const mode = Deno.args[0];
if (mode === "check") {
  const chunks: Uint8Array[] = [];
  for await (const chunk of Deno.stdin.readable) chunks.push(chunk);
  const wgsl = new TextDecoder().decode(new Uint8Array(chunks.flatMap((c) => [...c])));
  const compiled = await compile(wgsl);
  console.log(JSON.stringify(compiled.ok ? { ok: true } : { ok: false, error: compiled.error }));
} else if (mode === "run") {
  const jobs = JSON.parse(Deno.readTextFileSync(Deno.args[1]!)) as RunJob[];
  const results: Record<string, unknown> = {};
  for (const job of jobs) results[job.key] = await run(job);
  console.log(JSON.stringify(results));
} else {
  console.log(JSON.stringify({ ok: false, error: "usage: devgpu.ts check < kernel.wgsl | devgpu.ts run jobs.json" }));
}
