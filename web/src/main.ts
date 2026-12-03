import { PROTOCOL_VERSION } from "../../shared/protocol";
import type { Capabilities, DeviceStatus, ServerToWorker, WorkerToServer } from "../../shared/protocol";
import { probeGpu, runGpuJob } from "../gpu";
import { Face, Spark, credits } from "./face";
import { cleanOwner, describeDevice, hardware, loadDeviceId, loadOwner, saveDeviceId, saveOwner } from "./identity";
import { PoolLink, type LinkState } from "./link";
import { holdScreenAwake, isVisible, watchPower, watchVisibility, type Power } from "./presence";
import { Picture, tileGeometry } from "./picture";
import { Sky } from "./sky";

type Assignment = Extract<ServerToWorker, { t: "assign" }>;

interface Lease {
  leaseId: string;
  painting: boolean;
  dropped: boolean;
}

const gpuProbeWaitMs = 5000;
const progressGapMs = 300;
const horizonFromBottom = 0.2;
const starFromTop = 0.25;

const lines = {
  joining: "joining the pool",
  reconnecting: "reconnecting to the pool",
  waiting: "in the pool, waiting for work",
  noGpu: "your phone is in the pool as a star; its browser cannot lend its GPU",
  painting: "painting a piece of the sky",
  computing: "lending its GPU to a task",
  checking: "checking its work against another phone",
  rest: "the pool is painting the rest of the sky",
  piece: "you made this piece of Saturday's sky",
  back: "back in the pool",
  unpaid: "that piece did not match, so it went unpaid",
};

const face = new Face();
const spark = new Spark();
const canvas = document.getElementById("sky") as HTMLCanvasElement;

function viewport(): { width: number; height: number } {
  return { width: document.documentElement.clientWidth, height: document.documentElement.clientHeight };
}

function starPoint(): { x: number; y: number } {
  const { width, height } = viewport();
  const header = document.querySelector("header")!.getBoundingClientRect().bottom;
  return { x: width / 2, y: Math.max(header + 70, height * starFromTop) };
}

let picture: Picture;

const sky = new Sky(canvas, () => {
  const star = starPoint();
  const fit = picture.fitRect();
  const height = Math.max(1, viewport().height);
  return {
    starX: star.x,
    starY: star.y,
    horizonFromBottom: fit ? Math.min(0.8, (height - fit.bottom + 3) / height) : horizonFromBottom,
    shade: fit ? 1 : 0,
  };
});

picture = new Picture(
  {
    shown(on) {
      document.body.classList.toggle("picture", on);
      sky.setStarHalo(!on);
    },
    finale(on, cover) {
      document.body.classList.toggle("finale", on);
      sky.paused = on && cover;
    },
    headline(text, delayMs) {
      face.setHeadline(text, delayMs);
    },
    piece() {
      face.flash(lines.piece, 4200, "proud");
    },
    changed() {
      refreshLine();
    },
  },
  () => {
    const header = document.querySelector("header")!.getBoundingClientRect();
    const main = document.querySelector("main")!.getBoundingClientRect();
    const headline = document.getElementById("headline")!.getBoundingClientRect();
    const earned = document.getElementById("earned")!.getBoundingClientRect();
    const top = Math.max(header.bottom + 18, viewport().height * 0.1);
    return {
      top,
      bottom: Math.min(earned.top, main.top) - 22,
      reserveTop: Math.max(headline.top + 4 * 38, viewport().height * 0.24),
      reserveBottom: earned.top - 18,
      reserveBottomEnd: earned.bottom + 14,
    };
  },
);

let deviceId = loadDeviceId();
let owner = loadOwner();
let power: Power = { charging: null, battery: null };
let visible = isVisible();
let linkState: LinkState = "connecting";
let everJoined = false;
let verifying = false;
let gpuMissing = false;
let returning = false;
let current: Lease | null = null;
const queue: Assignment[] = [];
let lastStatusSent = "";

const caps: Capabilities = {
  kind: "web",
  name: "Browser",
  platform: "web",
  ...hardware(),
  llm: null,
  gpu: null,
};

const gpuProbe = probeGpu().catch(() => null);

const capsReady = (async () => {
  const [device, gpu] = await Promise.all([
    describeDevice().catch(() => ({ name: "Browser", platform: "web" })),
    Promise.race([gpuProbe, new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), gpuProbeWaitMs))]),
  ]);
  caps.name = device.name;
  caps.platform = device.platform;
  if (gpu === undefined) {
    gpuProbe.then((late) => {
      if (late) {
        caps.gpu = late;
        gpuMissing = false;
        refreshLine();
        link.restart();
      } else {
        markGpuMissing();
      }
    });
  } else if (gpu) {
    caps.gpu = gpu;
  } else {
    markGpuMissing();
  }
})();

function markGpuMissing(): void {
  gpuMissing = true;
  refreshLine();
}

function currentStatus(): DeviceStatus {
  return {
    state: !visible ? "away" : current ? "busy" : "idle",
    charging: power.charging,
    battery: power.battery,
  };
}

function reportStatus(): void {
  const status = currentStatus();
  const signature = JSON.stringify(status);
  if (signature === lastStatusSent) return;
  if (link.send({ t: "status", status })) lastStatusSent = signature;
}

function refreshLine(): void {
  const open = linkState === "open";
  document.body.classList.toggle("dim", !open && everJoined);
  sky.setDim(!open && everJoined);
  if (!open) {
    face.setLine(everJoined ? lines.reconnecting : lines.joining);
    return;
  }
  if (current && !current.dropped) face.setLine(current.painting ? lines.painting : lines.computing);
  else if (verifying) face.setLine(lines.checking);
  else if (picture.filling) face.setLine(lines.rest);
  else face.setLine(gpuMissing ? lines.noGpu : lines.waiting);
}

function setWorking(on: boolean): void {
  sky.setBusy(on);
  spark.setBusy(on);
}

function failJob(job: Assignment, error: string, startedAt: number): void {
  link.deliver({ t: "result", leaseId: job.leaseId, ok: false, error, metrics: { ms: Math.round(performance.now() - startedAt) } });
}

async function runNext(): Promise<void> {
  if (current) return;
  const job = queue.shift();
  if (!job) return;
  const startedAt = performance.now();
  if (job.kind !== "gpu") {
    failJob(job, "this web worker runs gpu jobs only", startedAt);
    void runNext();
    return;
  }
  if (!caps.gpu) {
    failJob(job, "WebGPU is not available in this browser", startedAt);
    void runNext();
    return;
  }
  const tile = tileGeometry(job.payload);
  const lease: Lease = { leaseId: job.leaseId, painting: tile !== null, dropped: false };
  current = lease;
  setWorking(true);
  refreshLine();
  reportStatus();
  let lastProgressAt = 0;
  try {
    const result = await runGpuJob(job.payload, (note) => {
      const now = performance.now();
      if (lease.dropped || now - lastProgressAt < progressGapMs) return;
      lastProgressAt = now;
      link.send({ t: "progress", leaseId: lease.leaseId, note });
    });
    if (!lease.dropped) {
      link.deliver({ t: "result", leaseId: lease.leaseId, ok: true, result, metrics: { ms: Math.round(performance.now() - startedAt) } });
      verifying = true;
    }
    if (tile) void picture.showPiece(job.jobId, tile, result);
  } catch (error) {
    if (!lease.dropped) failJob(job, error instanceof Error ? error.message : String(error), startedAt);
  } finally {
    current = null;
    setWorking(queue.length > 0);
    refreshLine();
    reportStatus();
    void runNext();
  }
}

function handle(message: ServerToWorker): void {
  switch (message.t) {
    case "welcome":
      if (message.deviceId && message.deviceId !== deviceId) {
        deviceId = message.deviceId;
        saveDeviceId(deviceId);
      }
      face.setEarned(message.earnedMicros ?? 0, everJoined);
      if (!everJoined) {
        face.greet(owner);
        spark.hello();
      } else if (returning) {
        face.flash(lines.back, 2600);
      }
      returning = false;
      everJoined = true;
      lastStatusSent = JSON.stringify(currentStatus());
      refreshLine();
      reportStatus();
      return;
    case "assign":
      if (!visible) {
        failJob(message, "device went away", performance.now());
        return;
      }
      queue.push(message);
      picture.wake();
      void runNext();
      return;
    case "cancel": {
      if (current?.leaseId === message.leaseId) current.dropped = true;
      const queued = queue.findIndex((job) => job.leaseId === message.leaseId);
      if (queued >= 0) queue.splice(queued, 1);
      refreshLine();
      return;
    }
    case "settled":
      verifying = false;
      face.setEarned(message.earnedMicros, true);
      if (message.accepted) {
        face.flash(`+${credits(message.paidMicros)} credits to your Creem wallet`, 2600, "paid");
        sky.flareUp();
        spark.earn();
      } else {
        face.flash(lines.unpaid, 3600);
      }
      refreshLine();
      return;
    default:
      return;
  }
}

function socketUrl(): string {
  const url = new URL("ws/worker", location.origin + "/");
  url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}

const link = new PoolLink(socketUrl(), {
  async hello(): Promise<WorkerToServer> {
    await capsReady;
    return { t: "hello", v: PROTOCOL_VERSION, deviceId, owner, caps: { ...caps }, status: currentStatus() };
  },
  message: handle,
  state(state) {
    linkState = state;
    if (state !== "open") {
      lastStatusSent = "";
      if (current) current.dropped = true;
      queue.length = 0;
      verifying = false;
    }
    refreshLine();
  },
});

face.handle.value = owner;
face.handle.addEventListener("keydown", (event) => {
  if (event.key === "Enter") face.handle.blur();
});
face.handle.addEventListener("focus", () => face.handle.select());
face.handle.addEventListener("blur", () => {
  const next = cleanOwner(face.handle.value);
  if (!next || next === owner) {
    face.handle.value = owner;
    return;
  }
  owner = next;
  face.handle.value = owner;
  saveOwner(owner);
  if (!current) link.restart();
});

watchVisibility((nowVisible) => {
  if (nowVisible === visible) return;
  visible = nowVisible;
  if (!visible) {
    if (current) current.dropped = true;
    queue.length = 0;
    returning = true;
  } else {
    link.nudge();
    if (linkState === "open" && returning) {
      returning = false;
      face.flash(lines.back, 2600);
    }
  }
  picture.setVisible(visible);
  refreshLine();
  reportStatus();
});

watchPower((next) => {
  power = next;
  reportStatus();
});

holdScreenAwake();

document.addEventListener("gesturestart", (event) => event.preventDefault());
document.addEventListener("dblclick", (event) => event.preventDefault());
document.addEventListener(
  "touchmove",
  (event) => {
    if (event.target !== face.handle) event.preventDefault();
  },
  { passive: false },
);

function frame(now: number): void {
  const star = starPoint();
  spark.place(star.x, star.y);
  face.tick(now);
  spark.tick(now);
  picture.tick(now);
  sky.tick(now);
  requestAnimationFrame(frame);
}

face.greet(owner, 5000);
refreshLine();
link.start();
picture.start();
requestAnimationFrame(frame);
