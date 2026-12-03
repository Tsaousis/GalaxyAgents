enum SkyShaderSource {
    static let text = #"""
#include <metal_stdlib>
using namespace metal;

struct SkyUniforms {
    float4 viewport;
    float4 pole;
    float4 aurora;
    float4 tone;
    float4 camera;
    float4 extra;
};

struct SpriteInstance {
    float4 posExtent;
    float4 colorSigma;
    float4 shape;
    float4 spike;
};

struct ArcInstance {
    float4 ends;
    float4 control;
    float4 color;
    float4 shape;
};

struct FullscreenOut {
    float4 position [[position]];
    float2 uv;
};

struct SpriteOut {
    float4 position [[position]];
    float2 local;
    uint index [[flat]];
};

struct ArcOut {
    float4 position [[position]];
    float along;
    float across;
    uint index [[flat]];
};

constant float3 kOxygenGreen = float3(0.24, 1.0, 0.13);
constant float3 kOxygenRed = float3(1.0, 0.03, 0.045);
constant float3 kNitrogenViolet = float3(0.85, 0.16, 0.75);
constant float kEarthRadius = 6371.0;
constant float kFieldHalfWidth = 2048.0;
constant int kArcSegments = 48;
constant float kFieldTilt = 0.22;
constant float kCurtainCurve = 1500.0;

constant float kStarCells[5] = { 9.0, 20.0, 44.0, 100.0, 220.0 };
constant float kStarMean[5] = { 0.8, 0.8, 0.75, 0.65, 0.55 };
constant float kStarMagnitude[5] = { 6.3, 5.0, 3.7, 2.5, 1.3 };

inline uint hashU(uint x) {
    x ^= x >> 16;
    x *= 0x7feb352du;
    x ^= x >> 15;
    x *= 0x846ca68bu;
    x ^= x >> 16;
    return x;
}

inline uint hash2u(int2 c, uint seed) {
    return hashU(uint(c.x) * 0x8da6b343u ^ hashU(uint(c.y) * 0xd8163841u ^ seed));
}

inline float hash21(int2 c, uint seed) {
    return float(hash2u(c, seed)) * (1.0 / 4294967296.0);
}

inline float2 hash22(int2 c, uint seed) {
    uint h = hash2u(c, seed);
    return float2(float(h & 0xffffu), float(h >> 16)) * (1.0 / 65536.0);
}

inline float gnoise(float2 p, uint seed) {
    float2 i = floor(p);
    float2 f = p - i;
    int2 c = int2(i);
    float2 w = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
    float a0 = hash21(c, seed) * 6.2831853;
    float a1 = hash21(c + int2(1, 0), seed) * 6.2831853;
    float a2 = hash21(c + int2(0, 1), seed) * 6.2831853;
    float a3 = hash21(c + int2(1, 1), seed) * 6.2831853;
    float v0 = dot(float2(cos(a0), sin(a0)), f);
    float v1 = dot(float2(cos(a1), sin(a1)), f - float2(1.0, 0.0));
    float v2 = dot(float2(cos(a2), sin(a2)), f - float2(0.0, 1.0));
    float v3 = dot(float2(cos(a3), sin(a3)), f - float2(1.0, 1.0));
    return mix(mix(v0, v1, w.x), mix(v2, v3, w.x), w.y);
}

inline float fbm(float2 p, uint seed, int octaves) {
    float sum = 0.0;
    float amplitude = 0.5;
    for (int i = 0; i < octaves; i++) {
        sum += amplitude * gnoise(p, seed + uint(i) * 1013u);
        p = float2(1.6 * p.x - 1.2 * p.y, 1.2 * p.x + 1.6 * p.y);
        amplitude *= 0.5;
    }
    return sum;
}

inline float ign(float2 p) {
    return fract(52.9829189 * fract(dot(p, float2(0.06711056, 0.00583715))));
}

inline float erfApprox(float x) {
    float x2 = x * x;
    float ax2 = 0.147 * x2;
    float r = sqrt(max(1.0 - exp(-x2 * (1.2732395 + ax2) / (1.0 + ax2)), 0.0));
    return x < 0.0 ? -r : r;
}

inline float3 blackbody(float temperature) {
    float3 lambda = float3(0.610, 0.550, 0.465);
    float3 l5 = lambda * lambda * lambda * lambda * lambda;
    float3 b = 1.0 / (l5 * (exp(14388.0 / (lambda * temperature)) - 1.0));
    float3 reference = 1.0 / (l5 * (exp(14388.0 / (lambda * 6500.0)) - 1.0));
    float3 c = b / reference;
    return c / dot(c, float3(0.2126, 0.7152, 0.0722));
}

inline float3 viewRay(float2 px, constant SkyUniforms& u) {
    float2 ndc = float2(px.x / u.viewport.x * 2.0 - 1.0, 1.0 - px.y / u.viewport.y * 2.0);
    float t = u.camera.x;
    float aspect = u.viewport.x / u.viewport.y;
    float pitch = u.camera.y;
    float3 forward = float3(0.0, sin(pitch), cos(pitch));
    float3 up = float3(0.0, cos(pitch), -sin(pitch));
    float3 right = float3(1.0, 0.0, 0.0);
    return normalize(forward + ndc.x * t * aspect * right + ndc.y * t * up);
}

inline float airmass(float elevation) {
    float degrees = max(elevation * 57.29578, -0.5);
    return 1.0 / (sin(max(elevation, -0.008)) + 0.50572 * pow(degrees + 6.07995, -1.6364));
}

inline float3 extinction(float elevation) {
    float3 tau = float3(0.075, 0.11, 0.21);
    return exp(-tau * min(airmass(elevation), 40.0));
}

struct CurtainShape {
    float distance;
    float brightness;
    float width;
    float edge;
};

inline CurtainShape curtainShape(int k, float e) {
    CurtainShape c;
    if (k == 0) {
        c.distance = 120.0 + 880.0 * pow(1.0 - e, 1.6);
        c.brightness = mix(0.4, 1.0, e);
        c.width = mix(8.0, 2.2, e);
        c.edge = 100.0;
    } else {
        c.distance = mix(1250.0, 300.0, e);
        c.brightness = smoothstep(0.35, 1.0, e) * 0.22;
        c.width = 4.0;
        c.edge = 96.0;
    }
    return c;
}

inline float curtainFold(float x, float t, int k, float e) {
    uint s = uint(k) * 7919u + 17u;
    float q = x / 330.0;
    float2 w = float2(fbm(float2(q * 0.8, t * 0.011 + float(k) * 3.0), s + 1u, 3),
                      fbm(float2(q * 0.8 + 3.7, t * 0.013), s + 2u, 3));
    float base = fbm(float2(q + 1.9 * w.x, 1.4 * w.y + t * 0.016), s + 3u, 4);
    float largeAmplitude = mix(50.0, 90.0, e) * (k == 0 ? 1.0 : 0.45);
    float q2 = x / 52.0;
    float warp = gnoise(float2(q2 * 0.5, t * 0.03 + float(k) * 1.7), s + 11u);
    float folds = gnoise(float2(q2 + 2.2 * warp, t * 0.05), s + 12u);
    float foldAmplitude = mix(4.0, 26.0, e) * (k == 0 ? 1.0 : 0.4) * smoothstep(-0.3, 0.4, gnoise(float2(x / 600.0, t * 0.02), s + 13u));
    float envelope = smoothstep(0.0, 0.35, gnoise(float2(x / 950.0 - t * 0.042, float(k) * 3.1 + 0.5), s + 4u) + 0.12);
    float wave = sin(x / 78.0 - t * (0.42 + 0.3 * e) + 4.0 * w.x);
    float waveAmplitude = mix(5.0, 30.0, e);
    return largeAmplitude * base + waveAmplitude * envelope * wave + foldAmplitude * folds;
}

inline float curtainSigned(float2 p, float h, float distance, float4 a) {
    return (p.y + kFieldTilt * (h - 100.0) - distance - a.x - p.x * p.x * (0.5 / kCurtainCurve)) * a.y;
}

inline float bundleTall(float x, float t, float drift, uint s) {
    return smoothstep(-0.25, 0.35, gnoise(float2((x + 0.4 * drift) / 38.0, t * 0.07), s + 14u));
}

fragment float4 fieldFragment(FullscreenOut in [[stage_in]], constant SkyUniforms& u [[buffer(0)]]) {
    int row = int(in.position.y);
    int k = row / 2;
    int part = row - k * 2;
    float x = (in.position.x / u.extra.y) * (2.0 * kFieldHalfWidth) - kFieldHalfWidth;
    float t = u.viewport.w;
    float e = u.aurora.x;
    float thinking = u.pole.w;
    uint s = uint(k) * 7919u + 17u;
    CurtainShape c = curtainShape(k, e);
    float drift = (3.0 + 7.0 * e + 9.0 * thinking) * t;
    float r1 = gnoise(float2((x + drift) / 2.3, t * 0.5), s + 6u);
    float r2 = gnoise(float2((x - 0.5 * drift) / 5.5, t * 0.28), s + 7u);
    float r3 = gnoise(float2((x + 0.35 * drift) / 16.0, t * 0.14), s + 8u);
    float rays = saturate(0.42 + 0.8 * r1 + 0.75 * r2 + 0.7 * r3);
    rays = rays * rays * rays;
    if (part == 0) {
        float fold = curtainFold(x, t, k, e);
        float slope = curtainFold(x + 0.75, t, k, e) - curtainFold(x - 0.75, t, k, e);
        slope = slope / 1.5 + x / kCurtainCurve;
        float slopeFactor = 1.0 / sqrt(1.0 + slope * slope);
        float patch = smoothstep(k == 1 ? -0.45 : -0.28, k == 1 ? 0.25 : 0.3, fbm(float2(x / (k == 1 ? 420.0 : 540.0) + t * 0.008, t * 0.018 + float(k) * 5.0), s + 5u, 3));
        float window = 1.0 - smoothstep(1250.0, 1950.0, abs(x));
        float pulsation = 1.0 + thinking * 0.22 * sin(t * 2.1 + x / 60.0);
        float body = c.brightness * patch * window * (mix(0.8, 0.55, e) + mix(0.4, 0.8, e) * rays) * pulsation;
        float jag = gnoise(float2((x + 0.6 * drift) / 14.0, t * 0.2), s + 15u);
        float hem = gnoise(float2((x - 0.3 * drift) / 3.2, t * 0.35), s + 17u);
        float depth = 0.6 + 1.6 * smoothstep(-0.4, 0.5, gnoise(float2((x + drift) / 1.7, t * 0.4), s + 18u));
        float edge = 5.0 * fbm(float2(x / 170.0, t * 0.03 + float(k)), s + 9u, 2) + 0.8 * e * jag + 1.2 * e * hem - 2.0 * e * rays * depth;
        return float4(fold, slopeFactor, body, edge);
    }
    float bundle = bundleTall(x, t, drift, s);
    float rayStrength = mix(0.1, 1.05, e) * rays * (0.1 + 0.9 * bundle * bundle);
    float lift = smoothstep(-0.35, 0.45, gnoise(float2((x + 0.5 * drift) / 11.0, t * 0.05), s + 16u));
    float rayHeight = mix(18.0, 36.0, e) * (0.4 + 1.9 * lift * lift);
    float red = (k == 0 ? 1.0 : 0.3) * smoothstep(0.35, 0.85, e) * smoothstep(0.0, 0.4, fbm(float2(x / 700.0, t * 0.01), s + 10u, 2));
    return float4(rayStrength, rayHeight, red, rays);
}

inline float profileAverage(float r0, float r1, float scale) {
    float lo = min(r0, r1);
    float hi = max(r0, r1);
    if (hi <= 0.0) {
        return 0.0;
    }
    float a = max(lo, 0.0);
    if (hi - lo < 1e-3) {
        return exp(-a / scale);
    }
    return scale * (exp(-a / scale) - exp(-hi / scale)) / (hi - lo);
}

inline float3 auroraEmission(float r0, float r1, float4 rayData, float e) {
    float border = mix(2.0, 4.5, e) * profileAverage(r0, r1, mix(7.0, 2.0, e)) * (0.6 + 0.6 * rayData.w);
    float body = profileAverage(r0, r1, mix(20.0, 24.0, e)) * mix(0.9, 0.25 + 0.9 * rayData.w, e);
    float rays = profileAverage(r0 - 2.0, r1 - 2.0, rayData.y);
    float green = (border + body) * (1.0 - 0.3 * min(rayData.x, 1.0)) + 0.8 * rayData.x * rays;
    float above = max(0.5 * (r0 + r1), 0.0);
    float nitrogen = e * e * profileAverage(r0, r1, 1.6) * rayData.w;
    float red = rayData.z * rayData.x * smoothstep(40.0, 110.0, above) * exp(-max(above - 110.0, 0.0) / 70.0);
    return green * kOxygenGreen + nitrogen * 0.35 * kNitrogenViolet + red * 0.8 * kOxygenRed;
}

vertex FullscreenOut fullscreenVertex(uint vid [[vertex_id]]) {
    float2 p = float2(float((vid << 1) & 2u), float(vid & 2u));
    FullscreenOut o;
    o.position = float4(p * 2.0 - 1.0, 0.0, 1.0);
    o.uv = float2(p.x, 1.0 - p.y);
    return o;
}

fragment float4 auroraFragment(FullscreenOut in [[stage_in]],
                               constant SkyUniforms& u [[buffer(0)]],
                               texture2d<float> field [[texture(0)]]) {
    constexpr sampler fs(coord::normalized, address::clamp_to_edge, filter::linear);
    float2 px = in.position.xy / u.camera.zw * u.viewport.xy;
    float3 d = viewRay(px, u);
    if (d.y < -0.004) {
        return float4(0.0, 0.0, 0.0, 1.0);
    }
    float horizontal = max(length(d.xz), 1e-4);
    float2 direction = d.xz / horizontal;
    float slope = d.y / horizontal;
    float e = u.aurora.x;
    int steps = int(u.aurora.y);
    float jitter = 0.25 + 0.5 * ign(in.position.xy);
    CurtainShape shapes[2] = { curtainShape(0, e), curtainShape(1, e) };
    float previousSigned[2] = { 0.0, 0.0 };
    float previousDistance = 0.0;
    float previousHeight = 0.0;
    float3 total = float3(0.0);
    for (int i = 0; i <= steps; i++) {
        float f = (float(i) + (i == 0 ? 0.0 : jitter)) / float(steps + 1);
        float h = 86.0 + 274.0 * pow(f, 1.75);
        float distance = 2.0 * h / (slope + sqrt(slope * slope + 2.0 * h / kEarthRadius));
        float2 p = direction * distance;
        float fieldU = (p.x + kFieldHalfWidth) / (2.0 * kFieldHalfWidth);
        float segment = length(float2(distance - previousDistance, h - previousHeight));
        for (int k = 0; k < 2; k++) {
            if (shapes[k].brightness <= 0.001) {
                continue;
            }
            float4 a = field.sample(fs, float2(fieldU, (float(k * 2) + 0.5) / 4.0));
            float signedDistance = curtainSigned(p, h, shapes[k].distance, a);
            if (i > 0 && a.z > 1e-4) {
                float w = shapes[k].width;
                float a0 = previousSigned[k] / w;
                float a1 = signedDistance / w;
                float g = 0.0;
                if (a0 * a1 < 0.0 || min(abs(a0), abs(a1)) < 3.5) {
                    float da = a1 - a0;
                    g = abs(da) > 1e-3 ? 0.8862269 * (erfApprox(a1) - erfApprox(a0)) / da : exp(-a0 * a0);
                }
                float weight = g;
                if (weight > 1e-4) {
                    float fc = (a0 * a1 < 0.0) ? a0 / (a0 - a1) : (abs(a0) < abs(a1) ? 0.0 : 1.0);
                    if (a0 * a1 < 0.0) {
                        float probeHeight = mix(previousHeight, h, fc);
                        float probeDistance = 2.0 * probeHeight / (slope + sqrt(slope * slope + 2.0 * probeHeight / kEarthRadius));
                        float2 probe = direction * probeDistance;
                        float4 ap = field.sample(fs, float2((probe.x + kFieldHalfWidth) / (2.0 * kFieldHalfWidth), (float(k * 2) + 0.5) / 4.0));
                        float sp = curtainSigned(probe, probeHeight, shapes[k].distance, ap) / w;
                        if (sp * a0 > 0.0) {
                            fc = fc + (1.0 - fc) * sp / (sp - a1);
                        } else {
                            fc = fc * a0 / (a0 - sp);
                        }
                    }
                    float hc = mix(previousHeight, h, fc);
                    float crossingDistance = 2.0 * hc / (slope + sqrt(slope * slope + 2.0 * hc / kEarthRadius));
                    float crossingU = (direction.x * crossingDistance + kFieldHalfWidth) / (2.0 * kFieldHalfWidth);
                    float4 ac = field.sample(fs, float2(crossingU, (float(k * 2) + 0.5) / 4.0));
                    float4 b = field.sample(fs, float2(crossingU, (float(k * 2) + 1.5) / 4.0));
                    float base = shapes[k].edge + ac.w;
                    if (a0 * a1 >= 0.0) {
                        b.x = 0.12 * mix(0.15, 1.6, e);
                    }
                    float span = (h - previousHeight) * min(1.0, 0.7 / max(abs(a1 - a0), 1e-3));
                    float quiet = (1.0 - e) * (1.0 - e);
                    float3 emission = auroraEmission(hc - span - 14.0 * quiet - base, hc + span + 3.0 * quiet - base, b, e);
                    total += ac.z * weight * segment * emission;
                }
            }
            previousSigned[k] = signedDistance;
        }
        previousDistance = distance;
        previousHeight = h;
    }
    float elevation = asin(clamp(d.y, -1.0, 1.0));
    total *= extinction(elevation) * u.aurora.z;
    return float4(total, 1.0);
}

inline float3 starField(float2 px, constant SkyUniforms& u, float elevation) {
    float scale = u.viewport.z;
    float2 rel = px - u.pole.xy;
    float ca = cos(u.pole.z);
    float sa = sin(u.pole.z);
    float2 q = float2(ca * rel.x + sa * rel.y, -sa * rel.x + ca * rel.y) / scale;
    float t = u.viewport.w;
    float mass = min(airmass(elevation), 12.0);
    float cluster = exp(1.5 * fbm(q / 280.0, 733u, 2));
    float band = dot(q, float2(0.83, 0.56)) - 180.0;
    float milky = exp(-band * band / (2.0 * 150.0 * 150.0));
    milky = milky > 0.01 ? milky * saturate(0.45 + 1.6 * fbm(q / 75.0, 741u, 2)) : 0.0;
    float3 color = float3(0.00026, 0.0003, 0.00036) * milky;
    for (int l = 0; l < 5; l++) {
        float cell = kStarCells[l];
        int2 baseCell = int2(floor(q / cell - 0.5));
        uint seed = 1709u + uint(l) * 7717u;
        float lambda = kStarMean[l] * cluster * (l < 2 ? 1.0 + 2.4 * milky : 1.0);
        float p0 = exp(-lambda);
        float p1 = p0 * (1.0 + lambda);
        float p2 = p1 + p0 * 0.5 * lambda * lambda;
        for (int n = 0; n < 4; n++) {
            int2 ci = baseCell + int2(n & 1, n >> 1);
            uint h = hash2u(ci, seed);
            float hc = float(h & 0xffffu) * (1.0 / 65536.0);
            int count = hc < p0 ? 0 : (hc < p1 ? 1 : (hc < p2 || l >= 2 ? 2 : 3));
            for (int j = 0; j < count; j++) {
                uint hj = hashU(h ^ (uint(j) * 0x9e3779b9u + 0x7f4a7c15u));
                float2 jitter = float2(float(hj & 0xffffu), float(hj >> 16)) * (1.0 / 65536.0);
                float2 r = (q - (float2(ci) + jitter) * cell) * scale;
                float r2 = dot(r, r);
                float reach = (l >= 3 ? 9.0 : 4.0) * scale + 1.5;
                if (r2 > reach * reach) {
                    continue;
                }
                uint hk = hashU(hj + 0x632be5abu);
                float um = float(hk & 0xffffu) * (1.0 / 65536.0);
                float th = float(hk >> 16) * (1.0 / 65536.0);
                float magnitude = kStarMagnitude[l] + 1.4 * pow(um, 0.6);
                float sigma = max((0.48 + 0.22 * saturate((3.6 - magnitude) / 2.6)) * scale, 0.62);
                if (r2 > 36.0 * sigma * sigma + 30.0 * scale * scale * float(magnitude < 2.6)) {
                    continue;
                }
                float flux = pow(10.0, -0.4 * (magnitude - 1.0));
                float psf = exp(-r2 / (2.0 * sigma * sigma));
                if (magnitude < 2.6) {
                    float halo = 1.6 * scale;
                    psf += 0.035 * pow(1.0 + r2 / (halo * halo), -2.5);
                }
                float temperature = th < 0.1 ? mix(10000.0, 25000.0, th / 0.1) : (th < 0.6 ? mix(5600.0, 8200.0, (th - 0.1) / 0.5) : mix(3100.0, 5600.0, (th - 0.6) / 0.4));
                float amount = 0.06 + 0.035 * mass;
                float twinkle = 1.0 + amount * 2.0 * gnoise(float2(t * 2.4 + um * 91.0, float(l) * 7.0 + th * 13.0), seed + 5u);
                color += blackbody(temperature) * flux * psf * twinkle;
            }
        }
    }
    return color * u.extra.z;
}

inline float2 landProfile(float x) {
    float ridge = 1.5 + 8.0 * smoothstep(-0.45, 0.5, fbm(float2(x / 760.0, 0.37), 501u, 3)) + 1.5 * fbm(float2(x / 90.0, 4.1), 507u, 2);
    float forest = smoothstep(-0.22, 0.22, fbm(float2(x / 280.0, 1.7), 502u, 3));
    float cell = 2.4;
    int ci = int(floor(x / cell));
    float trees = 0.0;
    for (int j = -4; j <= 4; j++) {
        int c = ci + j;
        uint hc = hashU(uint(c) * 0x9e3779b9u + 0x2545f491u);
        float present = float(hc & 0xffffu) / 65536.0;
        if (present > 0.35 + 0.6 * forest) {
            continue;
        }
        float h1 = float(hc >> 16) / 65536.0;
        uint hd = hashU(hc ^ 0x68e31da4u);
        float h2 = float(hd & 0xffffu) / 65536.0;
        float h3 = float(hd >> 16) / 65536.0;
        float height = (5.0 + 19.0 * h1 * h1 + 6.0 * h3) * (0.55 + 0.45 * forest);
        float center = (float(c) + h2) * cell;
        float halfWidth = height * 0.19 + 0.45;
        float dx = abs(x - center);
        if (dx >= halfWidth) {
            continue;
        }
        float profile = 1.0 - dx / halfWidth;
        float level = profile * height;
        float tiers = 1.0 - 0.09 * fract(level / 1.9 + h3);
        trees = max(trees, level * tiers);
    }
    return float2(ridge, ridge + trees);
}

fragment float4 skyFragment(FullscreenOut in [[stage_in]],
                            constant SkyUniforms& u [[buffer(0)]],
                            texture2d<float> aurora [[texture(0)]]) {
    constexpr sampler ls(coord::normalized, address::clamp_to_edge, filter::linear);
    float2 px = in.position.xy;
    float scale = u.viewport.z;
    float3 d = viewRay(px, u);
    float elevation = asin(clamp(d.y, -1.0, 1.0));
    float horizonY = u.aurora.w;
    float groundLight = u.extra.w;
    float3 sky = float3(0.0);
    if (px.y < horizonY + 1.0) {
        float vanRhijn = 1.0 / sqrt(max(1.0 - 0.9721 * cos(elevation) * cos(elevation), 0.02));
        float3 ext = extinction(elevation);
        sky += float3(0.52, 0.62, 0.40) * 0.00016 * vanRhijn * ext;
        sky += float3(0.55, 0.6, 0.5) * 0.0016 * exp(-max(elevation, 0.0) / 0.035);
        sky += float3(0.5, 0.58, 0.66) * 0.0024 * exp(-max(elevation, 0.0) / 0.08);
        sky += kOxygenGreen * groundLight * 0.3 * exp(-max(elevation, 0.0) / 0.06);
        sky += starField(px, u, elevation) * ext;
        float2 auroraUV = px / u.viewport.xy;
        float2 texel = 0.5 / float2(aurora.get_width(), aurora.get_height());
        sky += 0.25 * (aurora.sample(ls, auroraUV + float2(-texel.x, -texel.y)).rgb + aurora.sample(ls, auroraUV + float2(texel.x, -texel.y)).rgb + aurora.sample(ls, auroraUV + float2(-texel.x, texel.y)).rgb + aurora.sample(ls, auroraUV + texel).rgb);
    }
    float3 color = sky;
    float band = 32.0 * scale;
    if (px.y > horizonY - band) {
        float xPt = px.x / scale;
        float2 land = landProfile(xPt);
        float2 landNext = landProfile(xPt + 1.0 / scale);
        float yPt = (horizonY - px.y) / scale;
        float ridgeSlope = (landNext.x - land.x) * scale;
        float treeSlope = (landNext.y - land.y) * scale;
        float ridgeCover = saturate((land.x - yPt) * scale / sqrt(1.0 + ridgeSlope * ridgeSlope) + 0.5);
        float treeCover = saturate((land.y - yPt) * scale / sqrt(1.0 + treeSlope * treeSlope) + 0.5);
        float3 light = kOxygenGreen * groundLight * 0.05 + float3(0.0021, 0.0026, 0.0035);
        float3 ridgeSnow = light * 0.35;
        color = mix(color, ridgeSnow, ridgeCover);
        color = mix(color, float3(0.0), treeCover * (1.0 - ridgeCover * 0.0));
        if (px.y > horizonY) {
            float depression = max(-d.y, 1e-4);
            float2 world = float2(d.x, d.z) / depression * 1.7;
            float footprint = 1.7 / (depression * depression) * (u.camera.x * 2.0 / u.viewport.y);
            float detail = 1.0 - smoothstep(0.05, 0.6, footprint);
            float ripples = fbm(float2(world.x * 0.18, world.y * 0.7), 611u, 4) * detail;
            float drifts = fbm(float2(world.x * 0.015, world.y * 0.05), 612u, 3);
            float grazing = exp(-depression * 30.0);
            float3 snow = light * (0.04 + 0.8 * grazing) * saturate(1.0 + 1.4 * ripples + 1.0 * drifts);
            float shore = smoothstep(0.0, 2.5 * scale, px.y - horizonY);
            color = mix(float3(0.0), snow, shore);
        }
    }
    return float4(color, 1.0);
}

vertex SpriteOut spriteVertex(uint vid [[vertex_id]],
                              uint iid [[instance_id]],
                              constant SkyUniforms& u [[buffer(0)]],
                              const device SpriteInstance* sprites [[buffer(1)]]) {
    SpriteInstance s = sprites[iid];
    float2 corner = float2((vid & 1u) ? 1.0 : -1.0, (vid & 2u) ? 1.0 : -1.0);
    float2 local = corner * s.posExtent.z;
    float2 px = s.posExtent.xy + local;
    SpriteOut o;
    o.position = float4(px.x / u.viewport.x * 2.0 - 1.0, 1.0 - px.y / u.viewport.y * 2.0, 0.0, 1.0);
    o.local = local;
    o.index = iid;
    return o;
}

fragment float4 spriteFragment(SpriteOut in [[stage_in]],
                               constant SkyUniforms& u [[buffer(0)]],
                               const device SpriteInstance* sprites [[buffer(1)]]) {
    SpriteInstance s = sprites[in.index];
    float2 r = in.local;
    float r2 = dot(r, r);
    float sigma = s.colorSigma.w;
    float core = exp(-r2 / (2.0 * sigma * sigma));
    float haloRadius = s.shape.y;
    float halo = s.shape.x * pow(1.0 + r2 / (haloRadius * haloRadius), -2.4);
    float3 light = float3(core + halo);
    if (s.shape.z > 0.0) {
        float len = s.shape.w;
        float width = s.spike.z;
        float3 dispersion = float3(1.0 - 0.6 * s.spike.y, 1.0, 1.0 + 0.9 * s.spike.y);
        float3 spikes = float3(0.0);
        for (int j = 0; j < 2; j++) {
            float a = s.spike.x + float(j) * 1.5707963;
            float2 axis = float2(cos(a), sin(a));
            float along = abs(dot(r, axis));
            float across = dot(r, float2(-axis.y, axis.x));
            float falloff = exp(-across * across / (2.0 * width * width));
            float3 n = along * dispersion / len;
            float3 profile = 1.0 / (1.0 + pow(n * 10.0, float3(1.45)));
            float3 taper = saturate(1.0 - n);
            taper *= taper;
            float3 beads = 0.88 + 0.12 * cos(n * 46.0);
            spikes += falloff * profile * taper * beads;
        }
        light += s.shape.z * spikes;
    }
    return float4(s.colorSigma.rgb * light, 0.0);
}

vertex ArcOut arcVertex(uint vid [[vertex_id]],
                        uint iid [[instance_id]],
                        constant SkyUniforms& u [[buffer(0)]],
                        const device ArcInstance* arcs [[buffer(1)]]) {
    ArcInstance a = arcs[iid];
    int segment = int(vid / 2u);
    float side = (vid & 1u) ? 1.0 : -1.0;
    float s = float(segment) / float(kArcSegments);
    float2 p0 = a.ends.xy;
    float2 p1 = a.ends.zw;
    float2 c = a.control.xy;
    float2 position = (1.0 - s) * (1.0 - s) * p0 + 2.0 * (1.0 - s) * s * c + s * s * p1;
    float2 tangent = normalize(2.0 * (1.0 - s) * (c - p0) + 2.0 * s * (p1 - c) + float2(1e-5, 0.0));
    float2 normal = float2(-tangent.y, tangent.x);
    float w = a.shape.x;
    position += normal * side * w;
    ArcOut o;
    o.position = float4(position.x / u.viewport.x * 2.0 - 1.0, 1.0 - position.y / u.viewport.y * 2.0, 0.0, 1.0);
    o.along = s;
    o.across = side * w;
    o.index = iid;
    return o;
}

fragment float4 arcFragment(ArcOut in [[stage_in]],
                            constant SkyUniforms& u [[buffer(0)]],
                            const device ArcInstance* arcs [[buffer(1)]]) {
    ArcInstance a = arcs[in.index];
    float sigma = a.shape.y;
    float cross = exp(-in.across * in.across / (2.0 * sigma * sigma));
    float s = in.along;
    float head = a.control.z;
    float trail = a.control.w;
    float behind = head - s;
    float tail = saturate(1.0 - behind / (2.5 * trail));
    float light = behind >= 0.0 ? exp(-behind / trail) * tail * tail * tail : exp(behind / 0.004);
    float ends = smoothstep(0.0, a.shape.z, s) * smoothstep(1.0, 1.0 - a.shape.w, s);
    float3 color = a.color.rgb * (light + a.color.w) * cross * ends;
    return float4(color, 0.0);
}

fragment float4 finishFragment(FullscreenOut in [[stage_in]],
                               constant SkyUniforms& u [[buffer(0)]],
                               texture2d<float> hdr [[texture(0)]]) {
    uint2 p = uint2(in.position.xy);
    float3 c = max(hdr.read(p).rgb, 0.0) * u.tone.x;
    c = c * c / (c + 0.00035);
    float white = u.tone.y;
    float peak = max(c.r, max(c.g, c.b));
    c += (peak - c) * 0.6 * smoothstep(0.2 * white, 1.3 * white, peak);
    float knee = 0.62 * white;
    float range = white - knee;
    float3 over = max(c - knee, 0.0);
    c = min(c, knee) + range * (1.0 - exp(-over / range));
    float3 encoded = select(1.055 * pow(c, 1.0 / 2.4) - 0.055, c * 12.92, c <= 0.0031308);
    float frame = u.tone.z;
    float n0 = hash21(int2(p), 9187u + uint(frame) * 131u);
    float n1 = hash21(int2(p), 4271u + uint(frame) * 197u);
    float noise = (n0 + n1 - 1.0) / 255.0;
    encoded = max(encoded + noise * saturate(encoded * 600.0), 0.0);
    if (u.tone.w > 0.5) {
        float3 linear = select(pow((encoded + 0.055) / 1.055, 2.4), encoded / 12.92, encoded <= 0.04045);
        return float4(linear, 1.0);
    }
    return float4(saturate(encoded), 1.0);
}
"""#
}
