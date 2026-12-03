export const skyKernelWgsl = `
struct Params { v: array<u32, 16> }
@group(0) @binding(0) var<storage, read> params: Params;
@group(0) @binding(1) var<storage, read_write> out: array<u32>;

const EARTH_R: f32 = 6371.0;
const CAM_M: f32 = 1.6;
const CAM_KM: f32 = 0.0016;
const FIELD_TILT: f32 = 0.23;
const RIB_C: f32 = 0.9272;
const RIB_S: f32 = 0.3746;
const ARC_R: f32 = 3000.0;
const GREEN: vec3<f32> = vec3<f32>(0.25, 1.0, 0.12);
const RED: vec3<f32> = vec3<f32>(1.0, 0.03, 0.07);
const VIOLET: vec3<f32> = vec3<f32>(1.0, 0.08, 0.62);
const LUMA: vec3<f32> = vec3<f32>(0.2126, 0.7152, 0.0722);
const EXPOSURE: f32 = 0.62;
const GNP: vec3<f32> = vec3<f32>(-0.8675, -0.1981, 0.4560);
const GCEN: vec3<f32> = vec3<f32>(-0.0549, -0.8734, -0.4839);

struct Sky {
  kp: f32,
  cloud: f32,
  hour: f32,
  time: f32,
  pace: f32,
  band: f32,
  width: f32,
  spacing: f32,
  reach: f32,
  storm: f32,
  fade: f32,
  farEdge: f32,
  warp: f32,
  scale: f32,
  bright: f32,
  rays: f32,
  red: f32,
  violet: f32,
  ambient: vec3<f32>,
  seed: u32,
}

struct Emit {
  c: vec3<f32>,
  dist: f32,
}

struct Sample {
  c: vec3<f32>,
  starVis: f32,
}

fn pcg(v: u32) -> u32 {
  let s = v * 747796405u + 2891336453u;
  let w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u;
  return (w >> 22u) ^ w;
}

fn hash2(a: u32, b: u32) -> u32 {
  return pcg(a ^ pcg(b));
}

fn hash3(a: u32, b: u32, c: u32) -> u32 {
  return pcg(a ^ pcg(b ^ pcg(c)));
}

fn unit(h: u32) -> f32 {
  return f32(h >> 8u) * 5.9604645e-8;
}

fn gradAt(c: vec2<i32>, s: u32, f: vec2<f32>) -> f32 {
  let h = hash3(bitcast<u32>(c.x), bitcast<u32>(c.y), s);
  let g = vec2<f32>(f32(h & 65535u), f32(h >> 16u)) * (2.0 / 65535.0) - vec2<f32>(1.0);
  return dot(g, f);
}

fn noise(p: vec2<f32>, s: u32) -> f32 {
  let i = floor(p);
  let f = p - i;
  let c = vec2<i32>(i);
  let u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  let a = gradAt(c, s, f);
  let b = gradAt(c + vec2<i32>(1, 0), s, f - vec2<f32>(1.0, 0.0));
  let d = gradAt(c + vec2<i32>(0, 1), s, f - vec2<f32>(0.0, 1.0));
  let e = gradAt(c + vec2<i32>(1, 1), s, f - vec2<f32>(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(d, e, u.x), u.y);
}

fn vnoise(x: f32, s: u32) -> f32 {
  let i = floor(x);
  let f = x - i;
  let c = bitcast<u32>(i32(i));
  let u = f * f * (3.0 - 2.0 * f);
  return mix(unit(hash2(c, s)), unit(hash2(c + 1u, s)), u);
}

fn fbm(p: vec2<f32>, s: u32, octaves: u32, detail: f32) -> f32 {
  var sum = 0.0;
  var amp = 0.5;
  var q = p;
  var fade = detail;
  for (var i = 0u; i < octaves; i = i + 1u) {
    sum = sum + amp * noise(q, s + i * 1013u) * clamp(fade, 0.0, 1.0);
    q = vec2<f32>(q.x * 1.6 - q.y * 1.2, q.x * 1.2 + q.y * 1.6) + vec2<f32>(3.7, 1.3);
    amp = amp * 0.5;
    fade = fade * 0.5;
  }
  return sum;
}

fn makeSky(kp: f32, cloud: f32, hour: f32, time: f32, seed: u32) -> Sky {
  var s: Sky;
  s.kp = kp;
  s.cloud = cloud;
  s.hour = hour;
  s.time = time;
  s.pace = 0.35 + 0.65 * smoothstep(1.5, 6.0, kp);
  s.band = 760.0 - 175.0 * kp + 6.0 * kp * kp;
  s.width = 60.0 + 40.0 * kp;
  s.spacing = mix(150.0 + 40.0 * (1.0 - smoothstep(1.0, 6.0, kp)), 85.0, smoothstep(5.0, 8.0, kp));
  s.storm = smoothstep(4.5, 7.0, kp);
  s.reach = mix(400.0, 800.0, smoothstep(4.0, 8.0, kp));
  s.fade = mix(0.45, 0.85, smoothstep(4.5, 7.5, kp));
  s.farEdge = fromLane(2.6, s.spacing, s.reach);
  s.warp = 12.0 + 10.0 * kp;
  s.scale = 320.0 - 14.0 * kp;
  s.bright = 0.3 + 0.28 * kp + 0.03 * kp * kp;
  s.rays = 0.15 + 0.85 * smoothstep(1.5, 4.5, kp);
  s.red = 0.3 * smoothstep(2.5, 8.5, kp);
  s.violet = 0.8 * smoothstep(4.5, 6.0, kp);
  let cover = 0.03 + 0.6 * smoothstep(0.5, 8.0, kp);
  let lit = s.bright * cover;
  s.ambient = (mix(GREEN, vec3<f32>(0.55, 0.65, 0.8), 0.6) + RED * s.red * 0.4) * 0.2 * lit / (1.0 + 0.6 * lit) * (1.0 - 0.65 * cloud);
  s.seed = 0x6a09e667u;
  return s;
}

fn toLane(v: f32, sp: f32, reach: f32) -> f32 {
  if (v <= 0.0) {
    return v / sp;
  }
  return reach / (1.5 * sp) * log(1.0 + v / reach);
}

fn fromLane(q: f32, sp: f32, reach: f32) -> f32 {
  if (q <= 0.0) {
    return q * sp;
  }
  return reach * (exp(q * 1.5 * sp / reach) - 1.0);
}

fn rayOctave(along: f32, period: f32, s: u32, footprint: f32, power: f32, mean: f32) -> f32 {
  let r = pow(vnoise(along / period, s), power);
  let keep = clamp(period / (footprint * 4.0 + 0.0001) - 0.6, 0.0, 1.0);
  return mix(mean, r, keep);
}

fn aurora(pos: vec3<f32>, h: f32, sky: Sky, footprint: f32) -> Emit {
  let flow = sky.time * sky.pace;
  let foot0 = vec2<f32>(pos.x, pos.y + (h - 100.0) * FIELD_TILT);
  let rotated = vec2<f32>(foot0.x * RIB_C - foot0.y * RIB_S, foot0.x * RIB_S + foot0.y * RIB_C);
  let foot = vec2<f32>(rotated.x, rotated.y - rotated.x * rotated.x / ARC_R) + vec2<f32>(-0.45, -0.1) * flow;
  let s = sky.seed;
  let p = foot / sky.scale;
  let w1 = vec2<f32>(noise(p + vec2<f32>(3.1, 7.7) + vec2<f32>(0.0011, 0.0004) * flow, s ^ 0x1234u), noise(p + vec2<f32>(11.3, 1.9) - vec2<f32>(0.0004, 0.0011) * flow, s ^ 0x5678u));
  let p2 = p * 2.3 + w1 * 1.6;
  let w2 = vec2<f32>(noise(p2 + vec2<f32>(0.004, 0.0) * flow, s ^ 0x9abcu), noise(p2 + vec2<f32>(5.2, 8.3) - vec2<f32>(0.0, 0.004) * flow, s ^ 0xdef0u));
  var warped = foot + sky.warp * (vec2<f32>(0.7, 1.0) * w1 + 0.45 * w2);
  let p3 = warped / 85.0;
  let w3 = vec2<f32>(noise(p3 + vec2<f32>(0.012, 0.0) * flow, s ^ 0x1357u), noise(p3 + vec2<f32>(4.4, 2.2) + vec2<f32>(0.0, 0.01) * flow, s ^ 0x2469u));
  warped = warped + w3 * (5.0 + 34.0 * sky.rays);
  let fu = warped.x;
  let foldAmp = 6.0 + 13.0 * sky.rays;
  let fineAmp = 1.2 + 2.6 * sky.rays;
  let fold = noise(vec2<f32>(fu / 16.0 - flow * 0.25, warped.y / 36.0), s ^ 0x2468u) * foldAmp + noise(vec2<f32>(fu / 5.5 + flow * 1.1, warped.y / 15.0 + 3.0), s ^ 0x246au) * fineAmp;
  let v = warped.y - sky.band + fold;
  let u = warped.x;
  let kc = round(toLane(v, sky.spacing, sky.reach));
  var col = vec3<f32>(0.0);
  var dmin = 1.0e9;
  let slack = (1.0 + 0.06 * foldAmp + 0.15 * fineAmp) * (1.0 + abs(rotated.x) * 2.0 / ARC_R);
  for (var j: i32 = -1; j <= 1; j = j + 1) {
    let k = kc + f32(j);
    let ki = bitcast<u32>(i32(k));
    let hk = hash2(ki, s ^ 0x777u);
    let ck = fromLane(k + 0.5 * (unit(hk) - 0.5), sky.spacing, sky.reach);
    let presence = unit(pcg(hk ^ 0x99u));
    var env = 1.0;
    if (ck <= 0.0) {
      env = exp(-2.0 * ck * ck / (sky.width * sky.width)) * select(1.0, 0.2 + 0.5 * presence, k < 0.0);
    } else {
      env = exp(-ck / (sky.width * 2.8)) * select(1.0, pow(sky.fade, k) * (0.6 + 0.4 * presence), k > 0.0);
    }
    var d = v - ck;
    let along0 = u + f32(ki & 1023u) * 37.0;
    let along2 = along0 + flow * 1.4;
    let cellU = floor(along2 / 150.0);
    let hv = hash2(bitcast<u32>(i32(cellU)), hk ^ 0x5151u);
    var gain = slack;
    let vortex = clamp((0.4 * sky.rays - unit(hv)) * 12.0, 0.0, 1.0);
    if (vortex > 0.0) {
      let uc = (cellU + 0.33 + 0.34 * unit(pcg(hv))) * 150.0;
      let rad = 7.0 + 9.0 * unit(pcg(hv ^ 0x3u));
      let du = along2 - uc;
      let r2 = (du * du + d * d) / (rad * rad);
      if (r2 < 5.0) {
        let ang = (2.4 + 2.2 * unit(pcg(hv ^ 0x4u))) * exp(-r2) * vortex;
        d = sin(ang) * du + cos(ang) * d;
        gain = gain + ang;
      }
    }
    let sig0 = (0.55 + 0.8 * unit(pcg(hk))) * (1.0 + 0.3 * sky.rays);
    let sig = sqrt(sig0 * sig0 + 0.3 * footprint * footprint);
    let sigr = sig * 2.0 + 6.0;
    let reach = select(3.2 * sig, max(3.2 * sig, 2.6 * sigr), sky.red > 0.0);
    let twinOff = 52.0 + 22.0 * noise(vec2<f32>(along0 / 160.0, k * 2.9 + sky.time * 0.002), s ^ 0x71u);
    let d2 = d - twinOff;
    let greenGap = max(min(abs(d), abs(d2)) - 3.2 * sig, 0.0);
    let redGap = max(abs(d) - 2.6 * sigr, 0.0) + 6.0 + 1.0e4 * (1.0 - smoothstep(0.0, 0.05, sky.red));
    dmin = min(dmin, min(greenGap, redGap) / gain);
    if (env < 0.003 || min(abs(d), abs(d2)) > reach + 1.0) {
      continue;
    }
    let along = along0;
    let pn = smoothstep(-0.38, 0.4, noise(vec2<f32>(along / 115.0, k * 1.7 + sky.time * 0.004), s ^ 0x31u));
    let knot = smoothstep(0.2, 0.6, noise(vec2<f32>(along / 38.0, k * 3.1 + flow * 0.035), s ^ 0x32u));
    let seg = mix(smoothstep(-0.2, 0.3, noise(vec2<f32>(along / 24.0 + flow * 0.04, k * 5.3 + sky.time * 0.012), s ^ 0x33u)), 1.0, 0.65 * sky.storm);
    let patchy = (0.02 + 1.7 * pn * pn * pn + 1.9 * knot * pn) * (0.1 + 0.9 * seg) * 1.8;
    let a1 = along + flow * 11.0;
    let a2 = along - flow * 17.0;
    let r1 = rayOctave(a1, 3.6, hk ^ 0x51u, footprint, 7.0, 0.13);
    let r2 = rayOctave(a2, 1.1, hk ^ 0x52u, footprint, 3.0, 0.25);
    let r3 = rayOctave(along + flow * 1.5, 13.0, hk ^ 0x53u, footprint, 2.0, 0.33);
    let keepF = clamp(2.4 / (footprint * 4.0 + 0.0001) - 0.6, 0.0, 1.0);
    let flick = 1.0 + keepF * 1.4 * noise(vec2<f32>(along / 2.4, flow * 2.0), hk ^ 0x55u);
    let rayv = (r1 * 1.3 + r2 * 0.45 + r3 * 0.4) * flick;
    let strength = env * patchy;
    let hl = 101.0 - 3.0 * sky.rays + 6.0 * noise(vec2<f32>(along / 90.0, k + sky.time * 0.003), s ^ 0x61u) + 1.8 * noise(vec2<f32>(along / 4.5, k * 2.3 + flow * 0.25), s ^ 0x62u) - 1.0 * (rayv - 0.4) * sky.rays - 2.0 * knot * pn;
    let tall = min(rayv * rayv, 1.6);
    let above = h - hl;
    let a = max(above, 0.0);
    let soft = mix(2.4, 1.0, clamp(strength * 1.6, 0.0, 1.0)) * (1.0 + footprint * 1.2);
    let edge = smoothstep(-0.5 * soft, 0.6 * soft, above);
    let tail = exp(min(above, 0.0) / 4.5) * 0.22 * (0.3 + 0.7 * seg);
    let rise = max(edge, tail);
    let rayTop = vnoise(a1 / 3.6 + 0.37, hk ^ 0x54u);
    let rayN = mix(1.0, 0.25 + 1.1 * rayv, sky.rays);
    let gapped = mix(1.0, smoothstep(0.18, 0.6, rayv) * (0.4 + 1.0 * rayv), sky.rays);
    let upper = select(1.0, clamp((sky.fade - 0.3) / 0.55, 0.0, 1.0) * 0.8 + 0.12, k > 0.5);
    let green = rise * ((exp(-a / 2.2) * 0.7 + exp(-a / 7.0) * 0.4) * rayN * (0.2 + 0.8 * seg) + upper * (exp(-a / 13.0) * 0.45 * gapped + sky.rays * tall * exp(-a / (12.0 + mix(24.0, 120.0, smoothstep(0.02, 0.2, sky.red)) * rayTop * rayTop)) * 0.7));
    let twinSeg = smoothstep(-0.15, 0.3, noise(vec2<f32>(along / 30.0 - flow * 0.05, k * 4.1 + 9.0), s ^ 0x72u));
    let crossG = (exp(-d * d / (2.0 * sig * sig)) + exp(-d2 * d2 / (2.0 * sig * sig)) * 0.55 * twinSeg) * sig0 / sig;
    let crossR = exp(-d * d / (2.0 * sigr * sigr));
    let redh = smoothstep(165.0, 250.0, h) * exp(-max(h - 255.0, 0.0) / 90.0);
    let low = above + 0.5;
    let vio = exp(-low * low / 0.5) * sky.violet * smoothstep(0.35, 1.1, strength * rayN) * 1.5;
    let amp = strength * sky.bright;
    col = col + amp * (crossG * (GREEN * green + VIOLET * vio * rayN) + RED * crossR * redh * sky.red * (0.05 + tall) * 0.12);
  }
  let bandGap = max(-v - sky.width * 2.2, v - sky.farEdge) - 30.0;
  return Emit(col, max(dmin, bandGap));
}

fn shellT(dz: f32, hs: f32) -> f32 {
  let rc = EARTH_R + CAM_KM;
  let b = dz * rc;
  let c = (CAM_KM - hs) * (2.0 * EARTH_R + CAM_KM + hs);
  return -b + sqrt(max(b * b - c, 0.0));
}

fn altitude(p: vec3<f32>) -> f32 {
  let r2 = p.x * p.x + p.y * p.y;
  let z = p.z;
  let zz = EARTH_R + z;
  return (2.0 * EARTH_R * z + z * z + r2) / (sqrt(zz * zz + r2) + EARTH_R);
}

fn extinction(dz: f32) -> vec3<f32> {
  let airmass = 1.0 / (max(dz, 0.0) + 0.03 + 0.02 * exp(-max(dz, 0.0) * 40.0));
  return exp(-vec3<f32>(0.07, 0.1, 0.17) * airmass);
}

fn marchAurora(d: vec3<f32>, sky: Sky, jitter: f32, pixAngle: f32, maxSteps: u32) -> vec3<f32> {
  if (d.z < -0.0005) {
    return vec3<f32>(0.0);
  }
  let tIn = shellT(d.z, 86.0);
  let tOut = min(shellT(d.z, 250.0 + 140.0 * smoothstep(0.0, 0.08, sky.red)), 2600.0);
  let vmax = sky.band + sky.farEdge + 60.0;
  let sy = d.y * RIB_C + d.x * RIB_S;
  let sx = d.x * RIB_C - d.y * RIB_S;
  let curv = sx * sx / ARC_R;
  let vlim = vmax + 4.0;
  let t0 = tIn;
  var t1 = tOut;
  if (sy > 0.0001) {
    let disc = sy * sy - 4.0 * curv * vlim;
    if (disc > 0.0) {
      t1 = min(t1, 2.0 * vlim / (sy + sqrt(disc)));
    }
  }
  if (t1 <= t0) {
    return vec3<f32>(0.0);
  }
  let ch = sqrt(max(1.0 - d.z * d.z, 0.0));
  var col = vec3<f32>(0.0);
  var t = t0;
  var first = true;
  for (var i = 0u; i < maxSteps; i = i + 1u) {
    let p = d * t + vec3<f32>(0.0, 0.0, CAM_KM);
    let h = altitude(p);
    let footprint = t * pixAngle;
    let e = aurora(p, h, sky, footprint);
    let sinE = clamp(d.z + t * ch / EARTH_R, 0.0, 1.0);
    let cosE = sqrt(max(1.0 - sinE * sinE, 0.0));
    let dh = max(e.dist * 0.45, max(0.22, footprint * 0.45));
    let budget = (t1 - t) / f32(maxSteps - i);
    let dt = max(min(dh / max(cosE, 0.02), 6.0 / max(sinE, 0.02)), budget);
    if (first) {
      first = false;
      t = t + dt * jitter;
      if (t >= t1) {
        break;
      }
      continue;
    }
    let fade = exp(-max(t - 250.0, 0.0) / 500.0);
    let aer = smoothstep(200.0, 700.0, t) * 0.7;
    let ec = mix(e.c, vec3<f32>(dot(e.c, LUMA)) * vec3<f32>(0.45, 0.9, 1.35), aer) * fade;
    col = col + ec * min(dt, t1 - t);
    t = t + dt;
    if (t >= t1) {
      break;
    }
  }
  return col * extinction(d.z);
}

fn cloudLayer(d: vec3<f32>, sky: Sky, pixAngle: f32) -> vec2<f32> {
  if (sky.cloud < 0.005 || d.z < -0.0005) {
    return vec2<f32>(0.0, 0.0);
  }
  let tc = shellT(max(d.z, 0.0), 1.9);
  let cp = d.xy * tc;
  let s = sky.seed ^ 0xc10du;
  let detail = 1.0 / (tc * pixAngle / 0.08 + 0.25);
  let warpv = vec2<f32>(noise(cp / 9.0, s ^ 1u), noise(cp / 9.0 + vec2<f32>(7.0, 3.0), s ^ 2u));
  let n = fbm(cp / 2.6 + warpv * 1.1, s, 5u, detail * 4.0);
  let th = 0.135 - 0.27 * sky.cloud;
  var dens = smoothstep(th - 0.035, th + 0.07, n);
  let far = smoothstep(30.0, 130.0, tc);
  dens = mix(dens, clamp(sky.cloud * 1.15, 0.0, 1.0), far);
  let alpha = clamp(dens * 1.15, 0.0, 1.0) * smoothstep(0.0, 0.06, sky.cloud);
  return vec2<f32>(alpha, dens);
}

fn skyGlow(d: vec3<f32>, sky: Sky) -> vec3<f32> {
  let sz = max(d.z, 0.0);
  let vr = 1.0 / sqrt(1.0 - 0.9697 * (1.0 - sz * sz));
  let airglow = vec3<f32>(0.0015, 0.0019, 0.0025) * vr + vec3<f32>(0.001, 0.0014, 0.0032) + vec3<f32>(0.004, 0.005, 0.007) * exp(-sz * 26.0);
  let evening = 1.0 - smoothstep(16.5, 20.5, sky.hour);
  let morning = smoothstep(5.0, 8.5, sky.hour) * (1.0 - smoothstep(9.0, 12.0, sky.hour));
  let west = 0.35 + 0.65 * (1.0 - smoothstep(-0.9, 0.3, d.x));
  let twilight = (evening + morning * 0.6) * west * exp(-sz * 9.0) * vec3<f32>(0.04, 0.09, 0.24);
  let midnight = 1.0 - 0.25 * (1.0 - smoothstep(0.0, 2.5, abs(sky.hour - 24.0 * round(sky.hour / 24.0))));
  let north = smoothstep(-0.2, 0.6, d.y);
  let scatter = sky.ambient * 0.08 * exp(-sz * 8.0) + mix(GREEN, vec3<f32>(0.5, 0.65, 0.6), 0.45) * sky.bright * 0.0035 * exp(-sz * 10.0) * north;
  return (airglow * midnight + twilight) * mix(vec3<f32>(1.0), extinction(sz), 0.6) + scatter;
}

fn crownRadius(r: f32, base: f32) -> f32 {
  return base * sqrt(max(1.0 - pow(r, 2.4), 0.02)) * (0.8 + 0.3 * (1.0 - r));
}

fn spruce(ax: f32, z: f32, height: f32, hs: u32, side: f32) -> vec3<f32> {
  if (z < -0.5 || z > height + 0.6) {
    return vec3<f32>(0.0);
  }
  let heavy = unit(pcg(hs ^ 0x7u));
  let base = height * (0.075 + 0.045 * unit(hs));
  let r = clamp(z / height, 0.0, 1.0);
  var hit = vec3<f32>(0.0);
  if (ax < 0.06 + 0.5 * crownRadius(r, base) && z < height) {
    hit = vec3<f32>(1.0, 0.08, 0.0);
  }
  let sideId = select(11u, 23u, side > 0.0);
  let spacing = 0.95 + 0.55 * unit(pcg(hs));
  let phase = unit(pcg(pcg(hs)));
  let i0 = floor(z / spacing - phase) - 1.0;
  for (var k = 0; k < 3; k = k + 1) {
    let ti = i0 + f32(k);
    let th = hash3(bitcast<u32>(i32(ti)), hs, sideId);
    let zi = (ti + phase + 0.5 + 0.3 * (unit(th) - 0.5)) * spacing;
    if (zi > height || zi < 0.2 || unit(pcg(th ^ 0xau)) < 0.06) {
      continue;
    }
    let ri = clamp(zi / height, 0.0, 1.0);
    let li = crownRadius(ri, base) * (0.65 + 0.6 * unit(pcg(th))) * (0.9 + 0.3 * heavy) + 0.08;
    let hz = spacing * (0.8 + 0.5 * unit(pcg(th ^ 0x5u))) * (0.85 + 0.3 * heavy);
    let ox = (unit(pcg(th ^ 0x6u)) - 0.5) * 0.5 * li;
    let qx = (ax - ox) / li;
    let qz = (z - zi) / hz;
    let wob = 0.5 * (vnoise(qz * 2.6 + qx * 1.7 + f32(k) * 5.0, th ^ 0x8u) - 0.5) + 0.25 * (vnoise(qz * 7.0 - qx * 3.0, th ^ 0x9u) - 0.5);
    let rr = qx * qx + qz * qz;
    if (rr < 1.0 + wob) {
      let lit = clamp(0.62 + 0.3 * qz, 0.0, 1.0) * (0.8 + 0.2 * ri);
      let rim = smoothstep(0.5, 1.0, rr);
      let edge = smoothstep(0.7, 1.0 + wob, rr) * smoothstep(0.1, 0.8, qz);
      hit = vec3<f32>(1.0, max(hit.y, lit * (0.55 + 0.45 * heavy) + 0.35 * rim * lit), max(hit.z, edge));
    }
  }
  let cr = crownRadius(0.86, base) * (0.75 + 0.35 * heavy) + 0.1;
  let zc = height - cr * 0.7;
  let cq = vec2<f32>(ax / cr, (z - zc) / (cr * 1.35));
  let cr2 = dot(cq, cq);
  if (cr2 < 1.0) {
    hit = vec3<f32>(1.0, max(hit.y, 0.7 + 0.4 * clamp(cq.y, 0.0, 1.0)), max(hit.z, smoothstep(0.55, 1.0, cr2) * clamp(cq.y + 0.5, 0.0, 1.0)));
  }
  return hit;
}

fn treeLayer(d: vec3<f32>, depth: f32, depthJitter: f32, cellW: f32, prob: f32, hMin: f32, hMax: f32, salt: u32, gapA: f32, gapB: f32, girth: f32, span: i32) -> vec3<f32> {
  var best = vec3<f32>(1.0e9, 0.0, 0.0);
  let zNear = CAM_M + d.z * depth / d.y;
  if (zNear > hMax + 0.5) {
    return best;
  }
  if (CAM_M + d.z * (depth + depthJitter) / d.y < -0.6) {
    return best;
  }
  let rc = d.x / d.y;
  let cellR = cellW / depth;
  let cell = floor(rc / cellR);
  for (var j: i32 = -span; j <= span; j = j + 1) {
    let c = cell + f32(j);
    let hc = hash2(bitcast<u32>(i32(c)), salt);
    if (unit(hc) > prob) {
      continue;
    }
    let h2 = pcg(hc);
    let h3 = pcg(h2);
    let rt = (c + 0.5 + 0.8 * (unit(h2) - 0.5)) * cellR;
    let xm = rt * depth;
    if (xm > gapA && xm < gapB) {
      continue;
    }
    let dt = depth + depthJitter * unit(h3);
    let t = dt / d.y;
    let z = CAM_M + d.z * t;
    let hr = unit(pcg(h3));
    let height = mix(hMin, hMax, hr * hr * (3.0 - 2.0 * hr));
    let lean = (unit(pcg(h3 ^ 0x3u)) - 0.5) * 0.025;
    let dx = (rc - rt) * dt - lean * z - (vnoise(z * 0.3, h3 ^ 0xbu) - 0.5) * 0.08 * height;
    let sp = spruce(abs(dx) / girth, z, height, h3, dx);
    if (sp.x > 0.5 && t < best.x) {
      best = vec3<f32>(t, sp.y, sp.z);
    }
  }
  return best;
}

fn heroTree(d: vec3<f32>, xt: f32, depth: f32, height: f32, hs: u32) -> vec3<f32> {
  let t = depth / d.y;
  let z = CAM_M + d.z * t;
  let dx = d.x * t - xt - (vnoise(z * 0.3, hs ^ 0xbu) - 0.5) * 0.08 * height;
  let sp = spruce(abs(dx), z, height, hs, dx);
  if (sp.x > 0.5) {
    return vec3<f32>(t, sp.y, sp.z);
  }
  return vec3<f32>(1.0e9, 0.0, 0.0);
}

fn fellTan(ax: f32) -> f32 {
  let broad = noise(vec2<f32>(ax * 0.9 + 9.0, 3.1), 0xfe12u);
  let detail = noise(vec2<f32>(ax * 2.3 + 2.0, 7.3), 0xfe13u);
  return 0.03 + 0.042 * smoothstep(-0.45, 0.55, broad) + 0.009 * detail;
}

fn snowLight(sky: Sky) -> vec3<f32> {
  return sky.ambient + vec3<f32>(0.011, 0.014, 0.019);
}

fn lodgeSpill(g: vec2<f32>) -> vec3<f32> {
  let warm = vec3<f32>(1.0, 0.46, 0.16);
  var e = 0.0;
  for (var i = 0u; i < 3u; i = i + 1u) {
    let wx = 29.6 + 3.7 * f32(i) + 0.4 * f32(i * i);
    let dv = vec2<f32>(g.x - wx, g.y - 78.8);
    let front = clamp(-dv.y / (length(dv) + 0.001), 0.0, 1.0);
    e = e + front / (1.0 + dot(dv, dv) * 0.012);
  }
  return warm * e * 0.07;
}

fn renderSample(d: vec3<f32>, sky: Sky, jitter: vec3<f32>, pixAngle: f32) -> Sample {
  var res: Sample;
  res.starVis = 0.0;
  let near = treeLayer(d, 24.0, 12.0, 5.5, 0.85, 10.0, 18.0, sky.seed ^ 0x101u, -17.0, 15.0, 1.0, 1);
  let mid = treeLayer(d, 62.0, 25.0, 4.5, 0.75, 8.0, 16.0, sky.seed ^ 0x202u, -36.0, 46.0, 1.0, 1);
  let shore = treeLayer(d, 318.0, 40.0, 3.0, 0.97, 6.0, 16.0, sky.seed ^ 0x303u, 1.0e9, -1.0e9, 1.35, 2);
  let deep = treeLayer(d, 370.0, 150.0, 2.6, 1.0, 7.0, 14.0, sky.seed ^ 0x404u, 1.0e9, -1.0e9, 1.4, 2);
  var tree = near;
  let heroR = heroTree(d, 19.5, 21.0, 16.5, 0x7a11u);
  if (heroR.x < tree.x) {
    tree = heroR;
  }
  let heroR2 = heroTree(d, 23.5, 27.0, 12.0, 0x7a12u);
  if (heroR2.x < tree.x) {
    tree = heroR2;
  }
  if (mid.x < tree.x) {
    tree = mid;
  }
  if (shore.x < tree.x) {
    tree = shore;
  }
  if (deep.x < tree.x) {
    tree = deep;
  }
  var tTree = tree.x;
  var snowOnTree = tree.y;
  var rimOnTree = tree.z;
  var tLodge = 1.0e9;
  var lodgeCol = vec3<f32>(0.0);
  let light = snowLight(sky);
  let warm = vec3<f32>(1.0, 0.46, 0.16);
  let tw = 79.0 / d.y;
  let wx = d.x * tw;
  let wz = CAM_M + d.z * tw;
  var halo = 0.0;
  for (var i = 0u; i < 3u; i = i + 1u) {
    let cx = 29.6 + 3.7 * f32(i) + 0.4 * f32(i * i);
    let dv = vec2<f32>(wx - cx, (wz - 1.35) * 1.3);
    halo = halo + exp(-dot(dv, dv) * 1.4) * 0.6 + 0.12 / (1.0 + dot(dv, dv) * 0.5);
  }
  if (wx > 27.0 && wx < 41.0 && wz > -0.3 && wz < 2.7) {
    tLodge = tw;
    let band = fract(wz / 0.24);
    let seam = smoothstep(0.0, 0.18, band) * (1.0 - smoothstep(0.82, 1.0, band));
    lodgeCol = (light * 0.05 + warm * 0.006 * halo) * (0.55 + 0.45 * seam);
    for (var i = 0u; i < 3u; i = i + 1u) {
      let cx = 29.6 + 3.7 * f32(i) + 0.4 * f32(i * i);
      let qx = abs(wx - cx);
      let qz = abs(wz - 1.35);
      if (qx < 0.36 && qz < 0.28) {
        let bar = min(qx, qz);
        let mullion = mix(0.25, 1.0, smoothstep(0.02, 0.045, bar));
        lodgeCol = warm * 3.2 * mullion * (0.8 + 0.2 * f32(i));
      }
    }
  } else if (wx > 26.4 && wx < 41.6 && wz >= 2.7 && wz < 3.2) {
    tLodge = tw;
    lodgeCol = light * (0.45 + 0.2 * smoothstep(2.7, 3.2, wz)) + warm * 0.004 * halo;
  } else {
    let tRoof = (CAM_M - 3.2 + 0.5 * 78.6) / (d.y * 0.5 - d.z + 0.0001);
    let ry = d.y * tRoof;
    let rx = d.x * tRoof;
    if (tRoof > 0.0 && ry > 78.6 && ry < 83.6 && rx > 26.4 && rx < 41.6) {
      tLodge = tRoof;
      let drift = noise(vec2<f32>(rx * 0.6, ry * 1.5), 0x4f4fu);
      lodgeCol = light * (0.68 + 0.12 * drift);
    }
    let tc = 82.4 / d.y;
    let chx = d.x * tc;
    let chz = CAM_M + d.z * tc;
    if (chx > 38.0 && chx < 38.8 && chz > 3.5 && chz < 6.5 && tc < tLodge) {
      tLodge = tc;
      lodgeCol = select(light * 0.06, light * 0.6, chz > 6.15);
    }
  }
  let haloCol = warm * halo * 0.06;
  var tGround = 1.0e9;
  if (d.z < 0.0) {
    tGround = CAM_M / -d.z;
  }
  let tWall = 326.0 / d.y;
  let wallX = d.x * tWall;
  let wallZ = CAM_M + d.z * tWall;
  let wallTop = 2.2 + 2.6 * fbm(vec2<f32>(wallX / 9.0, 0.5), sky.seed ^ 0x3c3cu, 3u, 3.0);
  if (wallZ < wallTop && wallZ > -1.0 && tWall < tTree) {
    tTree = tWall;
    snowOnTree = 0.35 * smoothstep(-0.8, 0.0, wallZ - wallTop);
    rimOnTree = 0.0;
  }
  let tSolid = min(min(tTree, tLodge), tGround);
  let fellLimit = fellTan(d.x / d.y);
  let tanEl = d.z / sqrt(d.x * d.x + d.y * d.y);
  if (tSolid < 1.0e8) {
    if (tLodge <= tTree && tLodge <= tGround) {
      res.c = lodgeCol + haloCol;
      return res;
    }
    if (tTree <= tGround) {
      let haze = 1.0 - exp(-tTree / 2500.0);
      let tz = CAM_M + d.z * tTree;
      let warmth = lodgeSpill(vec2<f32>(d.x * tTree, d.y * tTree - 1.5)) * (1.0 - smoothstep(0.0, 1.0, abs(tz - 2.0) / 4.0)) * 0.7;
      let treeLight = mix(light, vec3<f32>(dot(light, LUMA)), 0.55);
      let rimLight = (vec3<f32>(dot(light, LUMA)) * vec3<f32>(0.55, 0.75, 1.0) + sky.ambient * 0.3) * rimOnTree * 0.3 * (1.0 - smoothstep(30.0, 90.0, tTree));
      let base = treeLight * (0.03 + 0.38 * snowOnTree) + warmth * (0.1 + snowOnTree) + rimLight;
      res.c = mix(base, skyGlow(vec3<f32>(d.x, d.y, 0.02), sky), haze * 0.5) + select(vec3<f32>(0.0), haloCol, tTree > 78.0);
      return res;
    }
    let g = vec2<f32>(d.x * tGround, d.y * tGround);
    let fadeDetail = clamp(1.0 - tGround / 140.0, 0.0, 1.0);
    let ripple = noise(vec2<f32>(g.x * 0.35 + g.y * 0.12, g.y * 1.1), sky.seed ^ 0x5a5au) * 0.7 + noise(g * vec2<f32>(1.3, 3.1), sky.seed ^ 0x5a5bu) * 0.3;
    let e = vec2<f32>(0.6, 0.0);
    let gs = vec2<f32>(0.022, 0.06);
    let h0 = noise(g * gs, 0x5a5cu) * 1.4 + noise(g * gs * 3.1, 0x5a5du) * 0.35;
    let hx = noise((g + e.xy) * gs, 0x5a5cu) * 1.4 + noise((g + e.xy) * gs * 3.1, 0x5a5du) * 0.35;
    let hy = noise((g + e.yx) * gs, 0x5a5cu) * 1.4 + noise((g + e.yx) * gs * 3.1, 0x5a5du) * 0.35;
    let nrm = normalize(vec3<f32>(-(hx - h0) / 0.6, -(hy - h0) / 0.6, 1.0));
    let sun = normalize(vec3<f32>(0.15, 0.75, 0.62));
    let facing = (0.62 + 0.55 * dot(nrm, sun)) * (1.0 + 0.12 * ripple * fadeDetail);
    var ao = 1.0;
    if (g.y > 280.0) {
      ao = mix(1.0, 0.12, smoothstep(280.0, 326.0, g.y));
    }
    let edgeL = smoothstep(18.0, 32.0, g.y) * (1.0 - smoothstep(-24.0, -14.0, g.x));
    ao = ao * (1.0 - 0.35 * edgeL);
    let depthTone = mix(0.62, 1.08, smoothstep(4.0, 120.0, tGround));
    let snowTint = mix(light, vec3<f32>(dot(light, LUMA)) * vec3<f32>(0.92, 0.98, 1.12), 0.35);
    var col = snowTint * 0.85 * facing * ao * depthTone + lodgeSpill(g);
    let sparkleCell = floor(g * 9.0);
    let sh = hash3(bitcast<u32>(i32(sparkleCell.x)), bitcast<u32>(i32(sparkleCell.y)), sky.seed ^ 0x5b5bu);
    if (unit(sh) < 0.0015 * (1.0 - smoothstep(4.0, 14.0, tGround))) {
      let sp = sparkleCell + vec2<f32>(unit(pcg(sh)), unit(pcg(pcg(sh))));
      let dd = (g * 9.0 - sp);
      col = col + (light * 10.0 + vec3<f32>(0.01)) * exp(-dot(dd, dd) * 40.0);
    }
    let grazing = exp(-(-tanEl) / 0.03);
    let rough = vec2<f32>(jitter.y - 0.5, jitter.z - 0.5);
    let r = normalize(vec3<f32>(d.x + rough.x * 0.4, d.y, -d.z + 0.02 + abs(rough.y) * 0.35));
    let refl = marchAurora(r, sky, jitter.x, pixAngle * 30.0, 40u);
    let cl = cloudLayer(r, sky, pixAngle * 30.0);
    col = col + refl * (1.0 - cl.x) * (0.06 + 0.22 * grazing) * ao;
    res.c = col + select(vec3<f32>(0.0), haloCol, tGround > 70.0);
    return res;
  }
  if (tanEl < fellLimit && d.y > 0.0) {
    let gap = fellLimit - tanEl;
    let rim = 1.0 - smoothstep(0.0, 0.004, gap);
    let horizon = skyGlow(vec3<f32>(d.x, d.y, 0.004), sky);
    res.c = mix(horizon * 0.45, light * 0.5, 0.35) + light * rim * 0.22 + haloCol;
    return res;
  }
  let aur = marchAurora(d, sky, jitter.x, pixAngle, 112u);
  let cl = cloudLayer(d, sky, pixAngle);
  let glow = skyGlow(d, sky);
  let behind = aur + glow;
  let lum = dot(aur, LUMA);
  let cloudCol = vec3<f32>(0.007, 0.008, 0.01) + sky.ambient * (0.05 + 0.28 * (1.0 - cl.y)) + behind * 0.4 * (1.0 - cl.y);
  res.c = behind * (1.0 - cl.x) + cloudCol * cl.x + haloCol;
  res.starVis = (1.0 - cl.x) * exp(-lum * 1.6);
  return res;
}

fn planck(t: f32) -> vec3<f32> {
  let lam = vec3<f32>(0.61, 0.55, 0.465);
  let b = 1.0 / (lam * lam * lam * lam * lam * (exp(vec3<f32>(14388.0) / (lam * t)) - vec3<f32>(1.0)));
  let w = 1.0 / (lam * lam * lam * lam * lam * (exp(vec3<f32>(14388.0) / (lam * 6500.0)) - vec3<f32>(1.0)));
  let c = b / w;
  return c / dot(c, LUMA);
}

fn starLayer(eq: vec3<f32>, cells: f32, prob: f32, m0: f32, m1: f32, salt: u32, pixAngle: f32, boost: f32) -> vec3<f32> {
  let a = abs(eq);
  var face = 0u;
  var uv = vec2<f32>(0.0);
  if (a.x >= a.y && a.x >= a.z) {
    face = select(1u, 0u, eq.x > 0.0);
    uv = eq.yz / a.x;
  } else if (a.y >= a.z) {
    face = select(3u, 2u, eq.y > 0.0);
    uv = eq.xz / a.y;
  } else {
    face = select(5u, 4u, eq.z > 0.0);
    uv = eq.xy / a.z;
  }
  let g = (uv * 0.5 + vec2<f32>(0.5)) * cells;
  let base = floor(g);
  let scale = 2.0 / cells / (1.0 + dot(uv, uv)) / pixAngle;
  let span = pow(10.0, -0.45 * (m1 - m0));
  var sum = vec3<f32>(0.0);
  for (var j: i32 = -1; j <= 1; j = j + 1) {
    for (var i: i32 = -1; i <= 1; i = i + 1) {
      let c = base + vec2<f32>(f32(i), f32(j));
      if (c.x < 0.0 || c.y < 0.0 || c.x >= cells || c.y >= cells) {
        continue;
      }
      let hc = hash3(u32(c.x) + face * 8192u, u32(c.y), salt);
      if (unit(hc) > prob * boost) {
        continue;
      }
      let h2 = pcg(hc);
      let h3 = pcg(h2);
      let h4 = pcg(h3);
      let h5 = pcg(h4);
      let sp = c + vec2<f32>(0.1 + 0.8 * unit(h2), 0.1 + 0.8 * unit(h3));
      let dd = (g - sp) * scale;
      let r2 = dot(dd, dd);
      let m = m1 + log2(unit(h4) * (1.0 - span) + span) * (0.30103 / 0.45);
      let flux = exp2(-0.4 * m * 3.321928);
      let bloat = 1.0 + 0.7 * clamp(flux * 0.5, 0.0, 1.0);
      let core = exp(-r2 / (1.1 * bloat)) * 0.29 / bloat;
      let halo = exp(-r2 / 14.0) * 0.0227;
      let x = unit(h5);
      var temp = 3400.0 + 2200.0 * x;
      if (x > 0.45) {
        temp = 5600.0 + 2200.0 * (x - 0.45) / 0.35;
      }
      if (x > 0.8) {
        temp = 7800.0 + 14000.0 * pow((x - 0.8) / 0.2, 2.0);
      }
      let tint = mix(vec3<f32>(1.0), planck(temp), 0.45);
      sum = sum + tint * flux * (core * 0.93 + halo * 0.07);
    }
  }
  return sum;
}

fn stars(d: vec3<f32>, cosL: f32, sinL: f32, pixAngle: f32, seed: u32) -> vec3<f32> {
  let lat = 0.07;
  let sphi = 0.93042;
  let cphi = 0.36650;
  let hx = cphi * d.z - sphi * d.y;
  let hy = -d.x;
  let hz = sphi * d.z + cphi * d.y;
  let eq = vec3<f32>(cosL * hx + sinL * hy, sinL * hx - cosL * hy, hz);
  let sb = dot(eq, GNP);
  let lx = dot(eq, GCEN);
  let ly = dot(eq, cross(GNP, GCEN));
  let cl = lx / max(sqrt(lx * lx + ly * ly), 0.0001);
  let core = 0.35 + 0.65 * (0.5 + 0.5 * cl) * (0.5 + 0.5 * cl);
  let dust = fbm(vec2<f32>(lx * 7.0 + ly * 2.3, sb * 26.0 + ly * 7.0), seed ^ 0x3d3du, 4u, 4.0);
  let band = exp(-sb * sb / 0.022) * core;
  let lanes = smoothstep(-0.25, 0.25, dust + 0.08 * (1.0 + lat));
  let mw = band * (0.45 + 0.55 * lanes);
  let milky = vec3<f32>(0.011, 0.011, 0.0105) * mw * (1.0 + 0.6 * exp(-sb * sb / 0.004));
  let bright = starLayer(eq, 26.0, 0.22, -1.0, 4.8, seed ^ 0xa11u, pixAngle, 1.0);
  let faint = starLayer(eq, 124.0, 0.62, 4.8, 9.0, seed ^ 0xb22u, pixAngle, 1.0 + 0.9 * mw);
  return (bright + faint) * 30.0 + milky;
}

fn tonemap(x: vec3<f32>) -> vec3<f32> {
  let a = x * (2.51 * x + vec3<f32>(0.03));
  let b = x * (2.43 * x + vec3<f32>(0.59)) + vec3<f32>(0.14);
  return clamp(a / b, vec3<f32>(0.0), vec3<f32>(1.0));
}

fn srgb(c: vec3<f32>) -> vec3<f32> {
  let lo = c * 12.92;
  let hi = 1.055 * pow(max(c, vec3<f32>(0.0)), vec3<f32>(1.0 / 2.4)) - vec3<f32>(0.055);
  return select(hi, lo, c <= vec3<f32>(0.0031308));
}

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= params.v[0]) {
    return;
  }
  let p = params.v[1] + gid.x;
  let width = params.v[3];
  let height = params.v[4];
  let tileW = max(params.v[7], 1u);
  let px = params.v[5] + p % tileW;
  let py = params.v[6] + p / tileW;
  let seed = params.v[2];
  let kp = clamp(bitcast<f32>(params.v[8]), 0.0, 9.0);
  let cloud = clamp(bitcast<f32>(params.v[9]), 0.0, 1.0);
  let hour = bitcast<f32>(params.v[10]);
  let samples = clamp(params.v[11], 1u, 32u);
  let cosL = bitcast<f32>(params.v[12]);
  let sinL = bitcast<f32>(params.v[13]);
  let cp = clamp(bitcast<f32>(params.v[14]), 0.0, 1.0);
  let sp = sqrt(max(1.0 - cp * cp, 0.0));
  let time = bitcast<f32>(params.v[15]);
  let sky = makeSky(kp, cloud, hour, select(0.0, time, time == time && abs(time) < 1.0e6), seed);
  let fw = f32(width);
  let fh = f32(height);
  let high = smoothstep(5.0, 8.0, kp);
  let tanH = 1.15 + 0.2 * high;
  let pixAngle = 2.0 * tanH / fw;
  let right = vec3<f32>(1.0, 0.0, 0.0);
  let up = vec3<f32>(0.0, -sp, cp);
  let fwd = vec3<f32>(0.0, cp, sp);
  let pixelId = py * width + px;
  let hp = hash2(pixelId, seed ^ 0x9e3779b9u);
  let rot = vec2<f32>(unit(hp), unit(pcg(hp)));
  let rotT = unit(pcg(pcg(hp)));
  let rotR = vec2<f32>(unit(pcg(hp ^ 0x51u)), unit(pcg(hp ^ 0x52u)));
  var acc = vec3<f32>(0.0);
  var vis = 0.0;
  for (var s = 0u; s < samples; s = s + 1u) {
    let fs = f32(s);
    let j = fract(rot + vec2<f32>(0.7548777, 0.5698403) * (fs + 0.5));
    let jt = fract(rotT + 0.618034 * fs);
    let jr = fract(rotR + vec2<f32>(0.5698403, 0.7548777) * fs);
    let sx = (2.0 * (f32(px) + j.x) / fw - 1.0) * tanH;
    let sy = (1.0 - 2.0 * (f32(py) + j.y) / fh) * tanH * fh / fw;
    let d = normalize(right * sx + up * sy + fwd);
    let r = renderSample(d, sky, vec3<f32>(jt, jr), pixAngle);
    acc = acc + r.c;
    vis = vis + r.starVis;
  }
  acc = acc / f32(samples);
  vis = vis / f32(samples);
  let cx = (2.0 * (f32(px) + 0.5) / fw - 1.0) * tanH;
  let cy = (1.0 - 2.0 * (f32(py) + 0.5) / fh) * tanH * fh / fw;
  let dc = normalize(right * cx + up * cy + fwd);
  if (vis > 0.0) {
    acc = acc + stars(dc, cosL, sinL, pixAngle, 0x3c6ef372u) * vis * extinction(dc.z);
  }
  let r2 = cx * cx + cy * cy;
  let cos4 = 1.0 / ((1.0 + r2) * (1.0 + r2));
  let vignette = mix(1.0, cos4, 0.45);
  let mapped = srgb(tonemap(acc * EXPOSURE * vignette));
  let dh = hash2(pixelId, seed ^ 0x85ebca6bu);
  let dither = vec3<f32>(unit(dh), unit(pcg(dh)), unit(pcg(pcg(dh)))) + vec3<f32>(unit(pcg(dh ^ 0x1u)), unit(pcg(dh ^ 0x2u)), unit(pcg(dh ^ 0x3u))) - vec3<f32>(1.0);
  let q = clamp(floor(mapped * 255.0 + vec3<f32>(0.5) + dither), vec3<f32>(0.0), vec3<f32>(255.0));
  let rgba = u32(q.x) | (u32(q.y) << 8u) | (u32(q.z) << 16u) | (255u << 24u);
  out[gid.x] = rgba;
}
`;
