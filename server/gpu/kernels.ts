import type { GpuPayload } from "../../shared/protocol";

const header = `struct Params { v: array<u32, 16> }
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read_write> out: array<u32>;

fn hash(x: u32) -> u32 {
  var h = x;
  h ^= h >> 16u;
  h *= 0x7feb352du;
  h ^= h >> 15u;
  h *= 0x846ca68bu;
  h ^= h >> 16u;
  return h;
}
`;

export const monteCarloWgsl = `${header}
fn unit(h: u32) -> f32 {
  return (f32(h >> 8u) + 0.5) / 16777216.0;
}

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= params.v[0]) { return; }
  let item = params.v[1] + gid.x;
  let samples = params.v[3];
  var state = hash(params.v[2] ^ hash(item));
  var below = 0u;
  var lowMid = 0u;
  var highMid = 0u;
  var above = 0u;
  for (var s = 0u; s < samples; s++) {
    state = hash(state + 0x9e3779b9u);
    let u1 = unit(state);
    state = hash(state + 0x9e3779b9u);
    let u2 = unit(state);
    let z = sqrt(-2.0 * log(u1)) * cos(6.2831853 * u2);
    if (z < -1.0) { below++; } else if (z < 0.0) { lowMid++; } else if (z < 1.0) { highMid++; } else { above++; }
  }
  let base = gid.x * 4u;
  out[base] = below;
  out[base + 1u] = lowMid;
  out[base + 2u] = highMid;
  out[base + 3u] = above;
}
`;

export const knapsackWgsl = `${header}
const ITEMS: u32 = 24u;

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= params.v[0]) { return; }
  let block = params.v[1] + gid.x;
  let perInvocation = params.v[3];
  let capacity = params.v[4];
  var bestValue = 0u;
  var bestMask = 0u;
  for (var k = 0u; k < perInvocation; k++) {
    let mask = block * perInvocation + k;
    var weight = 0u;
    var value = 0u;
    for (var item = 0u; item < ITEMS; item++) {
      if ((mask & (1u << item)) != 0u) {
        let h = hash(params.v[2] ^ (item * 0x9e3779b9u));
        weight += 10u + (h & 63u);
        value += 5u + ((h >> 8u) & 127u);
      }
    }
    if (weight <= capacity && value > bestValue) {
      bestValue = value;
      bestMask = mask;
    }
  }
  out[gid.x * 2u] = bestValue;
  out[gid.x * 2u + 1u] = bestMask;
}
`;

export const mandelbrotWgsl = `${header}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= params.v[0]) { return; }
  let pixel = params.v[1] + gid.x;
  let width = params.v[3];
  let height = params.v[4];
  let maxIter = params.v[5];
  let px = f32(pixel % width);
  let py = f32(pixel / width);
  let cx = -2.2 + 3.0 * (px + 0.5) / f32(width);
  let cy = -1.5 + 3.0 * (py + 0.5) / f32(height);
  var x = 0.0;
  var y = 0.0;
  var iter = 0u;
  loop {
    if (iter >= maxIter || x * x + y * y > 4.0) { break; }
    let nx = x * x - y * y + cx;
    y = 2.0 * x * y + cy;
    x = nx;
    iter++;
  }
  let shade = (iter * 255u) / maxIter;
  out[gid.x] = 0xff000000u | (shade << 16u) | ((iter & 15u) << 12u) | (255u - shade);
}
`;

export const contractionProbeWgsl = `${header}
fn unitRange(h: u32) -> f32 {
  return bitcast<f32>((h & 0x007fffffu) | 0x3f800000u);
}

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= params.v[0]) { return; }
  let item = params.v[1] + gid.x;
  let a = unitRange(hash(item * 3u + params.v[2]));
  let b = unitRange(hash(item * 3u + 1u + params.v[2]));
  let c = unitRange(hash(item * 3u + 2u + params.v[2])) - 2.0;
  out[gid.x] = bitcast<u32>(a * b + c);
}
`;

export const syntaxErrorWgsl = `struct Params { v: array<u32, 16> }
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read_write> out: array<u32>;

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= params.v[0]) { return; }
  let x = gid.x * 2u
  out[gid.x] = x;
}
`;

export const missingBindingWgsl = `struct Params { v: array<u32, 16> }
@group(0) @binding(0) var<uniform> params: Params;

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= params.v[0]) { return; }
}
`;

function params(seed: number, user: number[]): number[] {
  const slots = new Array(16).fill(0);
  slots[2] = seed;
  user.forEach((value, index) => {
    slots[3 + index] = value >>> 0;
  });
  return slots;
}

export interface SmokeCase {
  name: string;
  payload: GpuPayload;
}

export const smokeCases: SmokeCase[] = [
  {
    name: "montecarlo-boxmuller",
    payload: { wgsl: monteCarloWgsl, n: 1 << 20, words: 4, params: params(1234567, [64]), reduce: "sum", tolerance: 0.001 },
  },
  {
    name: "knapsack-sweep",
    payload: { wgsl: knapsackWgsl, n: 1 << 16, words: 2, params: params(42, [256, 700]), reduce: "concat", tolerance: 0 },
  },
  {
    name: "mandelbrot-image",
    payload: { wgsl: mandelbrotWgsl, n: 512 * 512, words: 1, params: params(0, [512, 512, 256]), reduce: "concat", tolerance: 0.01 },
  },
  {
    name: "contraction-probe",
    payload: { wgsl: contractionProbeWgsl, n: 1 << 16, words: 1, params: params(99, []), reduce: "concat", tolerance: 0 },
  },
];
