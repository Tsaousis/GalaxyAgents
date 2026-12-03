import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createKernelToolchain } from "../gpu/index";
import { skyKernelFor, skySamplesForKp, skyStyleOf, skyTiles } from "./index";

type RenderReport = {
  device: string;
  tiles: Array<{ key: string; gpuMs: number; wallMs: number }>;
  totalWallMs: number;
  totalGpuMs: number;
  repeatIdentical: boolean | null;
  chunkedIdentical: boolean | null;
};

function argValue(name: string, fallback: string): string {
  const index = process.argv.indexOf(`--${name}`);
  if (index >= 0 && index + 1 < process.argv.length) return process.argv[index + 1];
  return fallback;
}

function parsePair(text: string, label: string): [number, number] {
  const match = /^(\d+)x(\d+)$/.exec(text);
  if (!match) throw new Error(`--${label} must look like 1280x720, got ${text}`);
  return [Number(match[1]), Number(match[2])];
}

const harnessSource = fileURLToPath(new URL("./harness/SkyTiles.swift", import.meta.url));

async function harnessBinary(): Promise<string> {
  const source = readFileSync(harnessSource);
  const digest = new Bun.CryptoHasher("sha256").update(source).digest("hex").slice(0, 16);
  const dir = join(tmpdir(), "nightshift-sky-tiles");
  const binary = join(dir, `sky-tiles-${digest}`);
  if (existsSync(binary)) return binary;
  mkdirSync(dir, { recursive: true });
  const build = Bun.spawn(["xcrun", "swiftc", "-O", harnessSource, "-o", binary], { stdout: "pipe", stderr: "pipe" });
  const [stderr, code] = await Promise.all([new Response(build.stderr).text(), build.exited]);
  if (code !== 0) throw new Error(`swiftc failed (${code}): ${stderr}`);
  return binary;
}

const style = skyStyleOf(argValue("style", ""));
const kernelWgsl = skyKernelFor(style);
const kp = Number(argValue("kp", "5"));
const cloud = Number(argValue("cloud", "0"));
const hour = Number(argValue("hour", "23"));
const seed = Number(argValue("seed", "20261205"));
const samples = Number(argValue("samples", String(skySamplesForKp(kp, style))));
const [width, height] = parsePair(argValue("size", "1280x720"), "size");
const [tilesX, tilesY] = parsePair(argValue("tiles", "8x8"), "tiles");
const chunk = Number(argValue("chunk", "4096"));
const verify = process.argv.includes("--verify");
const time = Number(argValue("time", "0"));
const frames = Math.max(1, Math.floor(Number(argValue("frames", "1"))));
const fps = Number(argValue("fps", "12"));
const out = resolve(argValue("out", join(process.cwd(), `sky-kp${kp}-cloud${cloud}-h${hour}.png`)));
const stem = out.replace(/\.png$/i, "");
const framePath = (index: number) => (frames > 1 ? `${stem}-${String(index).padStart(4, "0")}.png` : out);

const check = await createKernelToolchain().check(kernelWgsl);
if (!check.ok) {
  console.error(check.error);
  process.exit(1);
}

const frameJobs = Array.from({ length: frames }, (_, index) => ({
  out: framePath(index),
  tiles: skyTiles({ name: "sky", width, height, tilesX, tilesY, kp, cloud, hour, seed, samples, time: time + index / fps, style }),
}));
const tiles = frameJobs[0].tiles;
const requestDir = join(tmpdir(), "nightshift-sky-tiles");
mkdirSync(requestDir, { recursive: true });
mkdirSync(dirname(out), { recursive: true });
const requestPath = join(requestDir, `request-${process.pid}.json`);
writeFileSync(requestPath, JSON.stringify({ msl: check.msl, width, height, chunk, verify, frames: frameJobs }));

const binary = await harnessBinary();
const run = Bun.spawn([binary, requestPath], { stdout: "pipe", stderr: "pipe" });
const [stdout, stderr, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
if (code !== 0) {
  console.error(stderr || stdout);
  process.exit(1);
}
const report = JSON.parse(stdout) as RenderReport;
let clip: string | null = null;
if (frames > 1 && Bun.which("ffmpeg")) {
  clip = `${stem}.mp4`;
  const encode = Bun.spawn(
    ["ffmpeg", "-y", "-loglevel", "error", "-framerate", String(fps), "-i", `${stem}-%04d.png`, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "16", clip],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [encodeErr, encodeCode] = await Promise.all([new Response(encode.stderr).text(), encode.exited]);
  if (encodeCode !== 0) {
    console.error(encodeErr);
    clip = null;
  }
}
const gpuTimes = report.tiles.map((tile) => tile.gpuMs).sort((a, b) => a - b);
const median = gpuTimes[Math.floor(gpuTimes.length / 2)] ?? 0;
if (process.argv.includes("--slowest")) console.error(JSON.stringify([...report.tiles].sort((a, b) => b.gpuMs - a.gpuMs).slice(0, 6).map((t) => `${t.key.split(":").pop()} ${t.gpuMs.toFixed(1)}`)));
const slowest = gpuTimes[gpuTimes.length - 1] ?? 0;
console.log(
  JSON.stringify(
    {
      out: framePath(0),
      frames,
      clip,
      device: report.device,
      size: `${width}x${height}`,
      tiles: report.tiles.length,
      tileSize: `${tiles[0]?.w}x${tiles[0]?.h}`,
      samples,
      kp,
      cloud,
      hour,
      time,
      style,
      kernelBytes: kernelWgsl.length,
      tileGpuMsMedian: Number(median.toFixed(2)),
      tileGpuMsMax: Number(slowest.toFixed(2)),
      totalGpuMs: Number((report.totalGpuMs / frames).toFixed(1)),
      totalWallMs: Number((report.totalWallMs / frames).toFixed(1)),
      repeatIdentical: report.repeatIdentical,
      chunkedIdentical: report.chunkedIdentical,
    },
    null,
    2,
  ),
);
