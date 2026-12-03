import { createKernelToolchain, f32Bits, validateGpuPayload } from "./index";
import { missingBindingWgsl, smokeCases, syntaxErrorWgsl } from "./kernels";

const fixturesPath = process.argv[2];
const toolchain = createKernelToolchain();
let failures = 0;

const fixtures = [];
for (const testCase of smokeCases) {
  const started = performance.now();
  const checked = await toolchain.check(testCase.payload.wgsl);
  const ms = (performance.now() - started).toFixed(1);
  if (!checked.ok) {
    failures++;
    console.log(`FAIL ${testCase.name}: ${checked.error}`);
    continue;
  }
  const cachedStart = performance.now();
  await toolchain.check(testCase.payload.wgsl);
  const cachedMs = (performance.now() - cachedStart).toFixed(2);
  console.log(`ok   ${testCase.name}: ${checked.msl.length} bytes of MSL in ${ms} ms (cached ${cachedMs} ms)`);
  fixtures.push({ name: testCase.name, payload: { ...testCase.payload, msl: checked.msl } });
}

for (const [name, wgsl] of [
  ["syntax-error", syntaxErrorWgsl],
  ["missing-binding", missingBindingWgsl],
] as const) {
  const checked = await toolchain.check(wgsl);
  if (checked.ok) {
    failures++;
    console.log(`FAIL ${name}: accepted a broken kernel`);
  } else {
    console.log(`ok   ${name} rejected:\n${checked.error.replace(/^/gm, "     ")}`);
  }
}

for (const testCase of smokeCases) {
  const problem = validateGpuPayload(testCase.payload);
  if (problem) {
    failures++;
    console.log(`FAIL ${testCase.name} payload: ${problem}`);
  }
}
const badParams = validateGpuPayload({ ...smokeCases[0].payload, params: [0, 0, 1, 0.5] });
console.log(`ok   payload with params[3] = 0.5 rejected: ${badParams}`);
if (!badParams || f32Bits(1) !== 0x3f800000) failures++;

if (fixturesPath) {
  await Bun.write(fixturesPath, JSON.stringify(fixtures, null, 1));
  console.log(`wrote ${fixtures.length} payloads to ${fixturesPath}`);
}
if (failures > 0) {
  console.log(`${failures} failure(s)`);
  process.exit(1);
}
console.log("kernel toolchain smoke passed");
