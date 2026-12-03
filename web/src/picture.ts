import type { GpuPayload, GpuResult, JobView, Snapshot, TaskView } from "../../shared/protocol";
import { dotCssPx, palette, threshold } from "./stipple";

export interface TileGeometry {
  width: number;
  height: number;
  x0: number;
  y0: number;
  w: number;
  h: number;
}

interface Group {
  name: string;
  width: number;
  height: number;
}

interface Fill {
  jobId: string;
  tile: TileGeometry;
  pixels: Uint8ClampedArray<ArrayBuffer>;
  startedAt: number;
  ms: number;
}

const tileKey = /^img:([^:]+):(\d+)x(\d+):(\d+),(\d+),(\d+),(\d+)$/;
const activeStates = new Set<TaskView["state"]>(["planning", "running", "synthesizing"]);
const recentMs = 180000;
const fetchLanes = 4;
const condenseMs = 620;
const headlineAfterFinaleMs = 1300;
const veilDensity = 0.74;
const edgeTopFraction = 0.1;
const edgeBottomFraction = 0.06;

export function tileGeometry(payload: GpuPayload): TileGeometry | null {
  if (payload.reduce !== "concat" || payload.words !== 1) return null;
  const [width, height, x0, y0, w] = payload.params.slice(3, 8);
  if (!width || !height || !w || x0 === undefined || y0 === undefined) return null;
  const h = Math.floor(payload.n / w);
  if (h < 1 || w * h !== payload.n || x0 + w > width || y0 + h > height) return null;
  return { width, height, x0, y0, w, h };
}

function keyGeometry(key: string): (TileGeometry & { name: string }) | null {
  const match = key.match(tileKey);
  if (!match) return null;
  const [, name, width, height, x0, y0, w, h] = match;
  return { name: name!, width: +width!, height: +height!, x0: +x0!, y0: +y0!, w: +w!, h: +h! };
}

function bytesOf(b64: string): Uint8Array | null {
  let raw: string;
  try {
    raw = atob(b64);
  } catch {
    return null;
  }
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

async function inflateRaw(bytes: Uint8Array): Promise<Uint8Array | null> {
  if (typeof DecompressionStream === "undefined") return null;
  try {
    const stream = new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch {
    return null;
  }
}

function opaque(raw: Uint8Array, count: number): Uint8ClampedArray<ArrayBuffer> | null {
  if (raw.length < count * 4) return null;
  const pixels = new Uint8ClampedArray(count * 4);
  pixels.set(raw.subarray(0, count * 4));
  for (let i = 3; i < pixels.length; i += 4) pixels[i] = 255;
  return pixels;
}

export async function resultPixels(result: { b64?: string; z64?: string }, count: number): Promise<Uint8ClampedArray<ArrayBuffer> | null> {
  if (result.b64) {
    const raw = bytesOf(result.b64);
    return raw ? opaque(raw, count) : null;
  }
  if (result.z64) {
    const packed = bytesOf(result.z64);
    const raw = packed ? await inflateRaw(packed) : null;
    return raw ? opaque(raw, count) : null;
  }
  return null;
}

async function imagePixels(url: string, tile: TileGeometry): Promise<Uint8ClampedArray<ArrayBuffer>> {
  const response = await fetch(new URL(url, location.origin + "/"));
  if (!response.ok) throw new Error(String(response.status));
  const blob = await response.blob();
  const scratch = document.createElement("canvas");
  scratch.width = tile.w;
  scratch.height = tile.h;
  const context = scratch.getContext("2d", { willReadFrequently: true });
  if (!context) throw new Error("no 2d context");
  context.imageSmoothingEnabled = false;
  await drawBlob(context, blob, tile);
  const pixels = context.getImageData(0, 0, tile.w, tile.h).data;
  for (let i = 3; i < pixels.length; i += 4) pixels[i] = 255;
  return pixels as Uint8ClampedArray<ArrayBuffer>;
}

async function bitmapOf(blob: Blob): Promise<ImageBitmap | null> {
  if (typeof createImageBitmap !== "function") return null;
  try {
    return await createImageBitmap(blob, { colorSpaceConversion: "none", premultiplyAlpha: "none" });
  } catch {
    return createImageBitmap(blob).catch(() => null);
  }
}

async function drawBlob(context: CanvasRenderingContext2D, blob: Blob, tile: TileGeometry): Promise<void> {
  const bitmap = await bitmapOf(blob);
  if (bitmap) {
    context.drawImage(bitmap, 0, 0, tile.w, tile.h);
    bitmap.close?.();
    return;
  }
  const url = URL.createObjectURL(blob);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    context.drawImage(image, 0, 0, tile.w, tile.h);
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function jsonPixels(url: string, tile: TileGeometry): Promise<Uint8ClampedArray<ArrayBuffer>> {
  const response = await fetch(new URL(url, location.origin + "/"));
  if (!response.ok) throw new Error(String(response.status));
  const pixels = await resultPixels((await response.json()) as GpuResult, tile.w * tile.h);
  if (!pixels) throw new Error("unreadable tile");
  return pixels;
}

function headlineOf(answer: string | undefined): string | null {
  if (!answer) return null;
  const first = answer
    .split("\n")
    .map((line) => line.replace(/^[#>*\-\s]+/, "").replace(/\*\*|__|`/g, "").trim())
    .find((line) => line.length > 0);
  return first ? first.slice(0, 160) : null;
}

function metered(): boolean {
  const connection = (navigator as Navigator & { connection?: { type?: string; saveData?: boolean } }).connection;
  return connection?.saveData === true || connection?.type === "cellular";
}

function inkRgb(): [number, number, number] {
  const hex = palette.ink.slice(1);
  return [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16)];
}

export interface PictureBounds {
  top: number;
  bottom: number;
  reserveTop: number;
  reserveBottom: number;
  reserveBottomEnd: number;
}

export interface PictureHandlers {
  shown(on: boolean): void;
  finale(on: boolean, cover: boolean): void;
  headline(text: string | null, delayMs: number): void;
  piece(): void;
  changed(): void;
}

export class Picture {
  private readonly frame = document.getElementById("frame") as HTMLElement;
  private readonly canvas = document.getElementById("picture") as HTMLCanvasElement;
  private readonly mine = document.getElementById("mine") as unknown as SVGSVGElement;
  private readonly veil = document.getElementById("veil") as HTMLCanvasElement;
  private readonly context = this.canvas.getContext("2d");
  private taskId: string | null = null;
  private group: Group | null = null;
  private landed = new Set<string>();
  private requested = new Set<string>();
  private covered = 0;
  private complete = false;
  private finished = false;
  private finaleAt = 0;
  private headline: string | null = null;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private polling = false;
  private visible = true;
  private queue: { jobId: string; url: string; png: boolean; tile: TileGeometry }[] = [];
  private cache = new Map<string, Uint8ClampedArray<ArrayBuffer>>();
  private lanes = 0;
  private fills: Fill[] = [];
  private own: { jobId: string; tile: TileGeometry; pixels: Uint8ClampedArray<ArrayBuffer> } | null = null;
  private showing = false;
  private pieceAnnounced = false;
  private fit: { top: number; bottom: number } | null = null;

  constructor(
    private readonly handlers: PictureHandlers,
    private readonly bounds: () => PictureBounds,
  ) {
    addEventListener("resize", () => this.place());
  }

  get filling(): boolean {
    return this.showing && !this.finished;
  }

  start(): void {
    this.poll(400);
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    if (visible) this.poll(0);
    else if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  wake(): void {
    this.poll(0);
  }

  async showPiece(jobId: string, tile: TileGeometry, result: GpuResult): Promise<void> {
    const pixels = await resultPixels(result, tile.w * tile.h);
    if (!pixels) return;
    if (!this.group || this.group.width !== tile.width || this.group.height !== tile.height) {
      this.useGroup({ name: this.group?.name ?? "", width: tile.width, height: tile.height });
    }
    this.own = { jobId, tile, pixels };
    if (!this.landed.has(jobId)) this.condense(jobId, tile, pixels);
    this.markMine(tile);
    this.reveal();
    if (!this.pieceAnnounced) {
      this.pieceAnnounced = true;
      this.handlers.piece();
    }
  }

  tick(now: number): void {
    if (!this.fills.length || !this.context) return;
    const still: Fill[] = [];
    for (const fill of this.fills) {
      const progress = Math.min(1, (now - fill.startedAt) / fill.ms);
      this.drawFill(fill, progress);
      if (progress < 1) still.push(fill);
    }
    this.fills = still;
    if (!still.length) this.maybeFinale();
  }

  private condense(jobId: string, tile: TileGeometry, pixels: Uint8ClampedArray<ArrayBuffer>): void {
    if (this.fills.some((fill) => fill.jobId === jobId)) return;
    this.fills.push({ jobId, tile, pixels, startedAt: performance.now(), ms: condenseMs });
  }

  private drawFill(fill: Fill, progress: number): void {
    this.putTile(fill.tile, fill.pixels, progress >= 1 ? 1 : 1 - Math.pow(1 - progress, 2.2));
  }

  private putTile(tile: TileGeometry, pixels: Uint8ClampedArray<ArrayBuffer>, shown: number): void {
    if (!this.context) return;
    const block = this.dotInImagePixels();
    const edgeTop = Math.max(1, tile.height * edgeTopFraction);
    const edgeBottom = Math.max(1, tile.height * edgeBottomFraction);
    const out = new Uint8ClampedArray(pixels.length);
    for (let y = 0; y < tile.h; y++) {
      const row = tile.y0 + y;
      const keep = Math.min(shown, (row + 0.5) / edgeTop, (tile.height - row - 0.5) / edgeBottom);
      if (keep <= 0) continue;
      const by = Math.floor(row / block);
      const start = y * tile.w * 4;
      if (keep >= 1) {
        out.set(pixels.subarray(start, start + tile.w * 4), start);
        continue;
      }
      for (let x = 0; x < tile.w; x++) {
        if (threshold(Math.floor((tile.x0 + x) / block), by) >= keep) continue;
        const i = start + x * 4;
        out[i] = pixels[i]!;
        out[i + 1] = pixels[i + 1]!;
        out[i + 2] = pixels[i + 2]!;
        out[i + 3] = 255;
      }
    }
    this.context.putImageData(new ImageData(out, tile.w, tile.h), tile.x0, tile.y0);
  }

  private dotInImagePixels(): number {
    const group = this.group;
    const width = this.frame.getBoundingClientRect().width;
    if (!group || width < 1) return 4;
    return Math.max(1, Math.round((dotCssPx * group.width) / width));
  }

  private reveal(): void {
    if (this.showing) return;
    this.showing = true;
    this.place();
    this.handlers.shown(true);
    this.handlers.changed();
  }

  private markMine(tile: TileGeometry): void {
    const style = this.mine.style;
    style.left = `calc(${(tile.x0 / tile.width) * 100}% - 5px)`;
    style.top = `calc(${(tile.y0 / tile.height) * 100}% - 5px)`;
    style.width = `calc(${(tile.w / tile.width) * 100}% + 10px)`;
    style.height = `calc(${(tile.h / tile.height) * 100}% + 10px)`;
    this.mine.classList.add("shown");
  }

  fitRect(): { top: number; bottom: number } | null {
    return this.finished && this.showing ? this.fit : null;
  }

  private place(): void {
    const group = this.group;
    if (!group) return;
    const width = document.documentElement.clientWidth;
    const height = document.documentElement.clientHeight;
    const portrait = width < height;
    const bandWidth = width;
    const bandHeight = (width * group.height) / group.width;
    const { top } = this.bounds();
    const bandTop = Math.max(top + 20, height * 0.15);
    this.frame.style.width = `${bandWidth}px`;
    this.frame.style.height = `${bandHeight}px`;
    document.body.classList.toggle("cover", !portrait);
    if (portrait) {
      this.fit = { top: bandTop, bottom: bandTop + bandHeight };
      this.frame.style.transform = `translate(0px, ${bandTop.toFixed(1)}px)`;
      document.documentElement.style.setProperty("--picture-bottom", `${(bandTop + bandHeight).toFixed(1)}px`);
    } else {
      this.fit = null;
      const scale = Math.max(width / bandWidth, height / bandHeight);
      const x = (width - bandWidth * scale) / 2;
      const y = (height - bandHeight * scale) / 2;
      this.frame.style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px) scale(${scale.toFixed(4)})`;
      if (this.finished) this.drawVeil(width, height);
    }
    if (this.finished) this.handlers.finale(true, !portrait);
  }

  private drawVeil(width: number, height: number): void {
    const cols = Math.ceil(width / dotCssPx);
    const rows = Math.ceil(height / dotCssPx);
    this.veil.width = cols;
    this.veil.height = rows;
    this.veil.style.width = `${cols * dotCssPx}px`;
    this.veil.style.height = `${rows * dotCssPx}px`;
    const context = this.veil.getContext("2d");
    if (!context) return;
    const { reserveTop, reserveBottom, reserveBottomEnd } = this.bounds();
    const fadeRows = 34;
    const topRows = reserveTop / dotCssPx;
    const bottomRows = reserveBottom / dotCssPx;
    const bottomEndRows = reserveBottomEnd / dotCssPx;
    const image = context.createImageData(cols, rows);
    const [r, g, b] = inkRgb();
    for (let y = 0; y < rows; y++) {
      const fromTop = topRows > 0 ? Math.min(1, Math.max(0, (topRows + fadeRows - y) / fadeRows)) : 0;
      const fromBottom = Math.min(1, Math.max(0, (y - bottomRows + fadeRows) / fadeRows), Math.max(0, (bottomEndRows + fadeRows - y) / fadeRows));
      const density = veilDensity * Math.max(fromTop, fromBottom);
      if (density <= 0) continue;
      for (let x = 0; x < cols; x++) {
        if (threshold(x + 29, y + 7) >= density) continue;
        const i = (y * cols + x) * 4;
        image.data[i] = r;
        image.data[i + 1] = g;
        image.data[i + 2] = b;
        image.data[i + 3] = 255;
      }
    }
    context.putImageData(image, 0, 0);
  }

  private poll(delay: number): void {
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      void this.fetchState();
    }, delay);
  }

  private async fetchState(): Promise<void> {
    if (this.polling || !this.visible) return;
    this.polling = true;
    let next = metered() ? 20000 : 6000;
    try {
      const response = await fetch(new URL("api/state", location.origin + "/"), { cache: "no-store" });
      if (response.ok) next = this.absorb((await response.json()) as Snapshot) ?? next;
    } catch {
      next = 5000;
    } finally {
      this.polling = false;
      if (this.visible) this.poll(next);
    }
  }

  private absorb(state: Snapshot): number | null {
    const task = state.tasks[0];
    if (!task) return null;
    if (task.id !== this.taskId) this.reset(task.id, task.jobs.some((job) => job.id === this.own?.jobId));
    const active = activeStates.has(task.state);
    const recent = !active && state.now - (task.finishedAt ?? task.createdAt) < recentMs;
    if (!active && !recent && !this.finished) return null;

    const tiles = task.jobs.filter((job) => job.key.startsWith("img:"));
    const newest = tiles.length ? keyGeometry(tiles[tiles.length - 1]!.key) : null;
    if (newest) {
      const group = this.group;
      if (!group || group.width !== newest.width || group.height !== newest.height || (group.name && group.name !== newest.name)) {
        this.useGroup({ name: newest.name, width: newest.width, height: newest.height });
      } else if (!group.name) {
        group.name = newest.name;
      }
    }
    if (this.group) for (const job of tiles) this.consider(job);

    const headline = task.state === "done" ? headlineOf(task.answer) : null;
    if (headline !== this.headline) {
      this.headline = headline;
      this.announce();
    }

    const waiting = this.group !== null && !this.finished;
    if (active || waiting) return 1200;
    return null;
  }

  private announce(): void {
    if (!this.finished || !this.headline) {
      this.handlers.headline(null, 0);
      return;
    }
    this.handlers.headline(this.headline, this.finaleAt + headlineAfterFinaleMs - performance.now());
  }

  private reset(taskId: string, keepOwn: boolean): void {
    const own = keepOwn ? this.own : null;
    this.taskId = taskId;
    this.pieceAnnounced = own !== null;
    this.cache.clear();
    this.group = null;
    this.own = null;
    this.landed.clear();
    this.requested.clear();
    this.queue = [];
    this.fills = [];
    this.covered = 0;
    this.complete = false;
    this.context?.clearRect(0, 0, this.canvas.width, this.canvas.height);
    this.mine.classList.remove("shown");
    if (this.finished) {
      this.finished = false;
      this.handlers.finale(false, false);
      this.place();
    }
    if (this.showing) {
      this.showing = false;
      this.handlers.shown(false);
    }
    if (this.headline) {
      this.headline = null;
      this.handlers.headline(null, 0);
    }
    if (own) {
      this.useGroup({ name: "", width: own.tile.width, height: own.tile.height });
      this.own = own;
      this.putTile(own.tile, own.pixels, 1);
      this.markMine(own.tile);
      this.reveal();
    }
    this.handlers.changed();
  }

  private useGroup(group: Group): void {
    this.group = group;
    this.landed.clear();
    this.requested.clear();
    this.queue = [];
    this.fills = [];
    this.covered = 0;
    this.complete = false;
    this.canvas.width = group.width;
    this.canvas.height = group.height;
    this.context?.clearRect(0, 0, group.width, group.height);
    this.place();
  }

  private consider(job: JobView): void {
    const tile = keyGeometry(job.key);
    const group = this.group!;
    if (!tile || tile.name !== group.name || tile.width !== group.width || tile.height !== group.height) return;
    if (job.state !== "accepted" || this.requested.has(job.id)) return;
    const result = job.result as { url?: string; png?: string; b64?: string; z64?: string } | undefined;
    if (!result) return;
    this.requested.add(job.id);
    const cached = this.cache.get(job.id);
    if (cached) {
      this.paint(job.id, tile, cached);
      return;
    }
    if (result.b64 || result.z64) {
      const groupAtStart = this.group;
      void resultPixels(result, tile.w * tile.h).then((pixels) => {
        if (this.group !== groupAtStart) return;
        if (pixels) this.paint(job.id, tile, pixels);
        else this.requested.delete(job.id);
      });
      return;
    }
    const url = result.png ?? result.url;
    if (!url) return;
    this.queue.push({ jobId: job.id, url, png: Boolean(result.png), tile });
    this.drain();
  }

  private drain(): void {
    while (this.lanes < fetchLanes && this.queue.length) {
      const next = this.queue.shift()!;
      const groupAtStart = this.group;
      this.lanes += 1;
      (next.png ? imagePixels(next.url, next.tile) : jsonPixels(next.url, next.tile))
        .then((pixels) => {
          this.cache.set(next.jobId, pixels);
          if (this.group === groupAtStart) this.paint(next.jobId, next.tile, pixels);
        })
        .catch(() => {
          if (this.group === groupAtStart) this.requested.delete(next.jobId);
        })
        .finally(() => {
          this.lanes -= 1;
          this.drain();
        });
    }
  }

  private paint(jobId: string, tile: TileGeometry, pixels: Uint8ClampedArray<ArrayBuffer>): void {
    const group = this.group;
    if (!group || !this.context || this.landed.has(jobId)) return;
    this.landed.add(jobId);
    this.covered += tile.w * tile.h;
    if (this.own?.jobId === jobId) {
      if (!this.fills.some((fill) => fill.jobId === jobId)) this.putTile(tile, pixels, 1);
    } else {
      this.condense(jobId, tile, pixels);
    }
    this.reveal();
    if (this.covered >= group.width * group.height) this.complete = true;
    this.maybeFinale();
  }

  private maybeFinale(): void {
    if (!this.complete || this.finished || this.fills.length) return;
    this.finished = true;
    this.finaleAt = performance.now();
    this.mine.classList.remove("shown");
    this.place();
    this.announce();
    this.handlers.changed();
  }
}
