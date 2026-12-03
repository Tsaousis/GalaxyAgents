export const noiseSize = 64;

export const palette = {
  ink: "#050a24",
  deep: "#0b1b5e",
  cobalt: "#1f3fb8",
  ice: "#9fc4ff",
  snow: "#f4f8ff",
  mint: "#49e3b4",
  teal: "#19b89a",
  pale: "#c9fff0",
  warm: "#ffe7a6",
} as const;

export const dotCssPx = 2;

function shuffleRandom(seed: number): () => number {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 4294967296;
  };
}

function blurWrapped(field: Float32Array, size: number): Float32Array {
  const taps = [1, 4, 6, 4, 1];
  const across = new Float32Array(field.length);
  const out = new Float32Array(field.length);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let sum = 0;
      for (let k = -2; k <= 2; k++) sum += taps[k + 2]! * field[y * size + ((x + k + size) % size)]!;
      across[y * size + x] = sum / 16;
    }
  }
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let sum = 0;
      for (let k = -2; k <= 2; k++) sum += taps[k + 2]! * across[((y + k + size) % size) * size + x]!;
      out[y * size + x] = sum / 16;
    }
  }
  return out;
}

function ranked(field: Float32Array): Float32Array {
  const order = Array.from(field.keys()).sort((a, b) => field[a]! - field[b]!);
  const out = new Float32Array(field.length);
  order.forEach((index, rank) => {
    out[index] = (rank + 0.5) / field.length;
  });
  return out;
}

function makeBlueNoise(): Uint8Array {
  const count = noiseSize * noiseSize;
  const random = shuffleRandom(0x5eed1e55);
  let field: Float32Array = new Float32Array(count);
  for (let i = 0; i < count; i++) field[i] = random();
  for (let pass = 0; pass < 5; pass++) {
    const low = blurWrapped(blurWrapped(field, noiseSize), noiseSize);
    for (let i = 0; i < count; i++) field[i] = field[i]! - low[i]!;
    field = ranked(field);
  }
  const bytes = new Uint8Array(count);
  for (let i = 0; i < count; i++) bytes[i] = Math.min(255, Math.floor(field[i]! * 256));
  return bytes;
}

export const blueNoise = makeBlueNoise();

export function threshold(x: number, y: number): number {
  return (blueNoise[(y & (noiseSize - 1)) * noiseSize + (x & (noiseSize - 1))]! + 0.5) / 256;
}
