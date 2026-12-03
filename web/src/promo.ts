// Promo loop of the worker screen: credits and their euro value ticking up together.
// Open /promo.html to watch it live; /promo.html?render exposes promoFrame(t) for frame-exact capture.
import { Sky } from "./sky";
import { blueNoise, noiseSize } from "./stipple";

const loopSeconds = 12;
const fadeSeconds = 0.3;
const blendSeconds = 1;
const creditsPerEuro = 400;
const startCents = 2500;
const centsPerSecond = 10;
const rollSeconds = 0.04;
const starFromTop = 0.27;
const horizonFromBottom = 0.2;
const energy = 0.85;

const creditsPerCent = creditsPerEuro / 100;
const grouping = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const creditsText = (cents: number) => grouping.format(cents * creditsPerCent);
const eurosText = (cents: number) => `€${(cents / 100).toFixed(2)}`;

function $(id: string): HTMLElement {
  return document.getElementById(id)!;
}

interface Odometer {
  set(previous: string, current: string, roll: number): void;
}

function odometer(host: HTMLElement, template: string): Odometer {
  const strips: (HTMLElement | null)[] = [];
  for (const char of template) {
    if (/\d/.test(char)) {
      const col = document.createElement("span");
      col.className = "col";
      const strip = document.createElement("span");
      strip.className = "strip";
      for (let i = 0; i < 20; i++) {
        const digit = document.createElement("span");
        digit.textContent = String(i % 10);
        strip.append(digit);
      }
      col.append(strip);
      host.append(col);
      strips.push(strip);
    } else {
      const text = document.createElement("span");
      text.textContent = char;
      host.append(text);
      strips.push(null);
    }
  }
  const shown: number[] = [];
  return {
    set(previous, current, roll) {
      strips.forEach((strip, i) => {
        if (!strip) return;
        const from = Number(previous[i]);
        const to = Number(current[i]);
        const position = from + ((to - from + 10) % 10) * roll;
        if (shown[i] === position) return;
        shown[i] = position;
        strip.style.transform = `translate3d(0, ${(-position).toFixed(4)}em, 0)`;
      });
    },
  };
}

const lastTick = Math.floor((loopSeconds - 2 * fadeSeconds) * centsPerSecond);
for (const format of [creditsText, eurosText]) {
  if (format(startCents).length !== format(startCents + lastTick).length) throw new Error("promo counter changes width");
}

const credits = odometer($("credits"), creditsText(startCents));
const euros = odometer($("euros"), eurosText(startCents));
$("rate").textContent = `+€${(centsPerSecond / 100).toFixed(2)} / sec`;
$("peg").textContent = `${grouping.format(creditsPerEuro)} credits = €1`;

const counters = $("counters");
const liveDot = $("live-dot");
const spark = $("spark");
const nextCanvas = $("sky-next") as unknown as HTMLCanvasElement;
const blendCanvas = $("sky-blend") as unknown as HTMLCanvasElement;
const blendContext = blendCanvas.getContext("2d", { willReadFrequently: true })!;

function starPoint(): { x: number; y: number } {
  const root = document.documentElement;
  const header = document.querySelector("header")!.getBoundingClientRect().bottom;
  return { x: root.clientWidth / 2, y: Math.max(header + 70, root.clientHeight * starFromTop) };
}

const skyLayout = () => {
  const star = starPoint();
  return { starX: star.x, starY: star.y, horizonFromBottom, shade: 0 };
};
const sky = new Sky($("sky") as unknown as HTMLCanvasElement, skyLayout);
const skyNext = new Sky(nextCanvas, skyLayout);

// Sky eases its state on wall-clock time; the promo pins that state so every frame is a pure function of t.
interface SkyState {
  startedAt: number;
  lastFrameAt: number;
  lastTickAt: number;
  flare: number;
  warm: number;
  energy: number;
  starVisible: number;
  horizon: number;
  shade: number;
}

function paintSky(target: Sky, seconds: number, flare: number, warm: number): void {
  const state = target as unknown as SkyState;
  const now = state.startedAt + seconds * 1000;
  Object.assign(state, { lastFrameAt: -Infinity, lastTickAt: now || 1, flare, warm, energy, starVisible: 1, horizon: horizonFromBottom, shade: 0 });
  target.tick(now);
}

// Dissolves the next loop's sky in over this one, cell by cell in blue-noise order, so the loop has no seam.
function dissolve(amount: number): void {
  blendCanvas.style.visibility = amount > 0 ? "visible" : "hidden";
  if (amount <= 0) return;
  const { width, height } = nextCanvas;
  if (blendCanvas.width !== width || blendCanvas.height !== height) {
    blendCanvas.width = width;
    blendCanvas.height = height;
    blendCanvas.style.width = nextCanvas.style.width;
    blendCanvas.style.height = nextCanvas.style.height;
  }
  blendContext.clearRect(0, 0, width, height);
  blendContext.drawImage(nextCanvas, 0, 0);
  const image = blendContext.getImageData(0, 0, width, height);
  const cut = amount * 256;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (blueNoise[(y % noiseSize) * noiseSize + (x % noiseSize)]! + 0.5 >= cut) image.data[(y * width + x) * 4 + 3] = 0;
    }
  }
  blendContext.putImageData(image, 0, 0);
}

const steps = (x: number, n: number) => Math.floor(Math.min(1, Math.max(0, x)) * n) / n;
const easeOut = (x: number) => 1 - (1 - x) ** 3;

function frame(t: number): void {
  t = ((t % loopSeconds) + loopSeconds) % loopSeconds;
  const beat = t - Math.floor(t);

  const s = (t + fadeSeconds) % loopSeconds;
  const ticks = Math.max(0, (s - fadeSeconds) * centsPerSecond);
  const n = Math.min(lastTick, Math.floor(ticks + 1e-6));
  const roll = n === 0 ? 1 : easeOut(Math.min(1, (ticks - n) / (rollSeconds * centsPerSecond)));
  const previous = startCents + Math.max(0, n - 1);
  const current = startCents + n;
  credits.set(creditsText(previous), creditsText(current), roll);
  euros.set(eurosText(previous), eurosText(current), roll);
  const shown = s < fadeSeconds ? steps(s / fadeSeconds, 3) : s > loopSeconds - fadeSeconds ? steps((loopSeconds - s) / fadeSeconds, 3) : 1;
  counters.style.opacity = String(shown);

  liveDot.style.opacity = beat < 0.5 ? "1" : "0.35";

  const pulse = Math.exp(-beat / 0.38);
  const bump = 0.75 * pulse * (1 - Math.exp(-(1 - pulse) * 14)) + 0.35 * pulse;
  const phase = (2 * Math.PI * t) / loopSeconds;
  const scale = 1 + 0.05 * Math.sin(phase * 3) + 0.03 * Math.sin(phase * 5 + 1.3) + bump;
  const star = starPoint();
  spark.style.transform = `translate(${star.x.toFixed(1)}px, ${star.y.toFixed(1)}px) scale(${scale.toFixed(3)})`;
  spark.classList.toggle("warm", beat < 0.52);

  const flare = 0.8 * Math.exp(-beat / 0.6);
  const warm = Math.exp(-beat / 0.45);
  paintSky(sky, t, flare, warm);
  const blend = (t - (loopSeconds - blendSeconds)) / blendSeconds;
  if (blend > 0) paintSky(skyNext, t - loopSeconds, flare, warm);
  dissolve(blend);
}

declare global {
  interface Window {
    promoFrame?: (t: number) => Promise<void>;
  }
}

if (new URLSearchParams(location.search).has("render")) {
  window.promoFrame = (t) =>
    new Promise((resolve) => {
      frame(t);
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    });
} else {
  const startedAt = performance.now();
  const loop = (now: number) => {
    frame((now - startedAt) / 1000);
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
}
