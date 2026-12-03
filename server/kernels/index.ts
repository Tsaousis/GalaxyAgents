import type { JobSpec } from "../../shared/protocol";
import { printKernelWgsl } from "./print.wgsl";
import { skyKernelWgsl } from "./sky.wgsl";

export { printKernelWgsl, skyKernelWgsl };

export type SkyStyle = "print" | "photo";
export const skyDefaultStyle: SkyStyle = "print";
export const printDefaultSamples = 1;

export const skyDefaultSamples = 8;
export const skyTileTolerance = 0.02;
export const skyMaxTime = 86400;

export interface SkyImageOptions {
  name: string;
  width: number;
  height: number;
  tilesX: number;
  tilesY: number;
  kp: number;
  cloud: number;
  hour: number;
  seed: number;
  samples?: number;
  time?: number;
  style?: SkyStyle;
}

export interface SkyTile {
  key: string;
  x0: number;
  y0: number;
  w: number;
  h: number;
  params: number[];
}

const bitsView = new DataView(new ArrayBuffer(4));

function f32Bits(value: number): number {
  bitsView.setFloat32(0, value, true);
  return bitsView.getUint32(0, true);
}

function clampNumber(value: number, low: number, high: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(high, Math.max(low, value));
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

export function skyStyleOf(style: unknown): SkyStyle {
  return style === "print" || style === "photo" ? style : skyDefaultStyle;
}

export function skyKernelFor(style: SkyStyle): string {
  return style === "print" ? printKernelWgsl : skyKernelWgsl;
}

export function skySamplesForKp(kp: number, style: SkyStyle = "photo"): number {
  if (style === "print") return printDefaultSamples;
  return kp >= 5 ? 6 : skyDefaultSamples;
}

export function skyCameraPitch(kp: number): number {
  const degrees = 18 + 14 * smoothstep(5, 8, kp);
  return (degrees * Math.PI) / 180;
}

export function skySiderealAngle(hour: number): number {
  const siderealHours = 4.8 + (hour - 24) * 1.0027379;
  return (siderealHours * 15 * Math.PI) / 180;
}

function tileSpans(total: number, count: number): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  for (let i = 0; i < count; i++) {
    const start = Math.floor((i * total) / count);
    const end = Math.floor(((i + 1) * total) / count);
    spans.push([start, end - start]);
  }
  return spans;
}

function revealOrder(width: number, height: number, tiles: SkyTile[], seed: number): SkyTile[] {
  const focusX = width * 0.5;
  const focusY = height * 0.36;
  const diagonal = Math.hypot(width, height);
  const ranked = tiles.map((tile, index) => {
    const cx = tile.x0 + tile.w / 2;
    const cy = tile.y0 + tile.h / 2;
    const dx = (cx - focusX) / diagonal;
    const dy = (cy - focusY) / diagonal;
    const radius = Math.hypot(dx * 0.85, dy * 1.25);
    const angle = Math.atan2(dy, dx);
    let h = (Math.imul(index + 1, 0x9e3779b1) ^ Math.imul(seed | 0, 0x85ebca6b)) >>> 0;
    h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d) >>> 0;
    h = (h ^ (h >>> 12)) >>> 0;
    const jitter = (h / 4294967296) * 0.035;
    const swirl = ((angle / (2 * Math.PI) + 0.5) % 1) * 0.02;
    return { tile, rank: radius + jitter + swirl };
  });
  ranked.sort((a, b) => a.rank - b.rank);
  return ranked.map((entry) => entry.tile);
}

export function skyTiles(opts: SkyImageOptions): SkyTile[] {
  const width = Math.max(1, Math.floor(opts.width));
  const height = Math.max(1, Math.floor(opts.height));
  const tilesX = Math.max(1, Math.min(width, Math.floor(opts.tilesX)));
  const tilesY = Math.max(1, Math.min(height, Math.floor(opts.tilesY)));
  const kp = clampNumber(opts.kp, 0, 9, 3);
  const cloud = clampNumber(opts.cloud, 0, 1, 0);
  const hour = clampNumber(opts.hour, 0, 24, 23);
  const style = skyStyleOf(opts.style);
  const samples = Math.round(clampNumber(opts.samples ?? skySamplesForKp(kp, style), 1, 32, skySamplesForKp(kp, style)));
  const seed = (Math.floor(Math.abs(opts.seed)) >>> 0) || 1;
  const time = clampNumber(opts.time ?? 0, 0, skyMaxTime, 0);
  const pitch = skyCameraPitch(kp);
  const sidereal = skySiderealAngle(hour + time / 3600);
  const tiles: SkyTile[] = [];
  for (const [y0, h] of tileSpans(height, tilesY)) {
    for (const [x0, w] of tileSpans(width, tilesX)) {
      tiles.push({
        key: `img:${opts.name}:${width}x${height}:${x0},${y0},${w},${h}`,
        x0,
        y0,
        w,
        h,
        params: [
          w * h,
          0,
          seed,
          width,
          height,
          x0,
          y0,
          w,
          f32Bits(kp),
          f32Bits(cloud),
          f32Bits(hour),
          samples,
          f32Bits(Math.cos(sidereal)),
          f32Bits(Math.sin(sidereal)),
          f32Bits(Math.cos(pitch)),
          f32Bits(time),
        ],
      });
    }
  }
  return revealOrder(width, height, tiles, seed);
}

export function skyImageJobs(opts: SkyImageOptions): JobSpec[] {
  const wgsl = skyKernelFor(skyStyleOf(opts.style));
  return skyTiles(opts).map((tile) => ({
    key: tile.key,
    title: `Sky tile ${tile.x0},${tile.y0} (${tile.w}x${tile.h})`,
    kind: "gpu" as const,
    payload: {
      wgsl,
      n: tile.w * tile.h,
      words: 1,
      params: tile.params,
      reduce: "concat" as const,
      tolerance: skyTileTolerance,
    },
  }));
}
