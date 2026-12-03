import { deflateSync, inflateRawSync } from "node:zlib";
import type { GpuPayload, GpuResult } from "../shared/protocol";

export const MAX_TILE_BYTES = 64 * 1024 * 1024;

export type Unpacked = { ok: true; result: unknown; wire: string | null } | { ok: false; error: string };

export function unpackGpuResult(result: unknown, payload: GpuPayload): Unpacked {
  if (payload.reduce !== "concat" || !result || typeof result !== "object") return { ok: true, result, wire: null };
  const r = result as GpuResult;
  if (typeof r.z64 !== "string") return { ok: true, result, wire: typeof r.b64 === "string" ? `b64 ${r.b64.length} chars` : null };
  const expected = payload.n * payload.words * 4;
  if (!(expected > 0) || expected > MAX_TILE_BYTES) return { ok: false, error: `a ${expected}-byte buffer is outside the ${MAX_TILE_BYTES}-byte limit` };
  let raw: Buffer;
  try {
    raw = inflateRawSync(Buffer.from(r.z64, "base64"), { maxOutputLength: expected + 1 });
  } catch (e) {
    return { ok: false, error: `z64 does not inflate to at most ${expected} bytes (${String((e as Error)?.message ?? e).slice(0, 80)})` };
  }
  if (raw.length !== expected) return { ok: false, error: `z64 inflates to ${raw.length} bytes, expected ${expected}` };
  const { z64, ...rest } = r;
  return { ok: true, result: { ...rest, b64: raw.toString("base64") }, wire: `z64 ${z64.length} chars for ${expected} bytes` };
}

export function tileDims(payload: GpuPayload): { width: number; height: number } | null {
  if (payload.reduce !== "concat" || payload.words !== 1) return null;
  const width = Number(payload.params?.[7]);
  if (!Number.isInteger(width) || width <= 0 || width > 16_384 || payload.n % width !== 0) return null;
  const height = payload.n / width;
  if (height <= 0 || height > 16_384) return null;
  return { width, height };
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), body.length + 4);
  return out;
}

export function encodePng(rgba: Uint8Array, width: number, height: number): Buffer {
  if (rgba.length !== width * height * 4) throw new Error(`expected ${width * height * 4} RGBA bytes, got ${rgba.length}`);
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) raw.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
