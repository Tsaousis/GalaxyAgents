import qrcode from "qrcode-generator";
import { PRODUCT_NAME } from "./brand";
import { Sky } from "./sky";
import { dotCssPx, threshold } from "./stipple";
import type { DashEvent, DeviceKind, DeviceView, JobView, Requirements, ServerToDash, Snapshot, TaskView } from "../../shared/protocol";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const credits = (micros: number) => Math.round(micros).toLocaleString("en-US");
const usd = (micros: number) => `$${(micros / 1e6).toFixed(micros < 1e5 ? 4 : 2)}`;
const clock = (t: number) => new Date(t).toTimeString().slice(0, 8);

const KINDS: { kind: DeviceKind; label: string; color: string; at: [number, number] }[] = [
  { kind: "iphone", label: "iPhones", color: "#9fc4ff", at: [0.22, 0.22] },
  { kind: "ipad", label: "iPads", color: "#c9fff0", at: [0.78, 0.22] },
  { kind: "mac", label: "MacBooks", color: "#ffe7a6", at: [0.2, 0.6] },
  { kind: "web", label: "Browsers", color: "#c4b5ff", at: [0.8, 0.6] },
  { kind: "cloud", label: "Verda cloud", color: "#49e3b4", at: [0.5, 0.74] },
];
const CORE_Y = 0.42;
const kindInfo = (k: DeviceKind) => KINDS.find((x) => x.kind === k) ?? KINDS[3]!;

let state: Snapshot | null = null;
const devById = new Map<string, DeviceView>();
const jobById = new Map<string, JobView>();

function canRun(d: DeviceView, req: Requirements): boolean {
  if (req.gpu && !d.caps.gpu) return false;
  if (req.llm === "small" && !d.caps.llm) return false;
  if (req.llm === "medium" && d.caps.llm?.tier !== "medium") return false;
  if (req.minRamGb && d.caps.ramGb < req.minRamGb) return false;
  return true;
}

function needs(j: JobView): string {
  if (j.requires.gpu || j.kind === "gpu") return "needs a GPU shard, checked on 2 devices";
  if (j.requires.llm === "medium") return "needs a mid-size model + web search";
  if (j.requires.llm === "small") return "a small on-device model is enough";
  return "any device";
}

function devName(d: DeviceView | undefined, id: string): string {
  if (!d) return id;
  const owner = d.owner && d.owner !== d.caps.name ? ` · ${d.owner}` : "";
  return `${d.caps.name}${owner}`;
}

function currentTask(): TaskView | undefined {
  return state?.tasks.slice().sort((a, b) => b.createdAt - a.createdAt)[0];
}

// ---------- header ----------
let qrFor = "";
function renderHeader(s: Snapshot) {
  const url = `${(s.publicUrl || location.origin).replace(/\/$/, "")}/join`;
  if (url !== qrFor) {
    qrFor = url;
    $("join-url").textContent = url.replace(/^https?:\/\//, "");
    const qr = qrcode(0, "M");
    qr.addData(url);
    qr.make();
    $("qr").innerHTML = qr.createSvgTag({ cellSize: 2, margin: 0, scalable: true });
  }
}

// ---------- chat: query, live activity, answer ----------
type Act = { t: number; tool: string; text: string; cls?: string };
const expanded = new Set<string>();
let lastTaskId = "";

function toolOf(text: string): string {
  if (/^planning with/i.test(text)) return "plan";
  if (/search/i.test(text)) return "keenable.search";
  if (/\bread|pages?\b|fetch|time machine|forecast/i.test(text)) return "keenable.fetch";
  if (/kernel|gpu|shard|tile|render|simulat/i.test(text)) return "gpu";
  if (/verif|check/i.test(text)) return "verify";
  return "plan";
}

function activity(t: TaskView, s: Snapshot): Act[] {
  const acts: Act[] = t.notes.map((n) => ({ t: n.t, tool: toolOf(n.text), text: n.text.replace(/^planning with /, "planning with ") }));
  const starts = t.jobs.flatMap((j) => j.attempts.map((a) => a.startedAt));
  if (t.jobs.length) {
    const online = s.devices.filter((d) => d.online);
    const llm = online.filter((d) => d.caps.llm).length;
    const gpu = online.filter((d) => d.caps.gpu).length;
    acts.push({ t: (starts.length ? Math.min(...starts) : s.now) - 1, tool: "list_compute()", text: `${online.length} devices online · ${llm} with a local LLM · ${gpu} with a GPU` });
    acts.push({ t: (starts.length ? Math.min(...starts) : s.now) - 0.5, tool: "plan", text: `split into ${t.jobs.length} subtask${t.jobs.length === 1 ? "" : "s"}: ${t.jobs.map((j) => j.kind).filter((k, i, a) => a.indexOf(k) === i).join(", ")}` });
  }
  for (const j of t.jobs) {
    for (const a of j.attempts) {
      const d = devById.get(a.deviceId);
      acts.push({ t: a.startedAt, tool: "dispatch", text: `${j.title} → ${devName(d, a.deviceId)}${a.backup ? " (backup)" : ""}` });
      const end = a.startedAt + (a.metrics?.ms ?? 0) + 0.1;
      if (a.state === "rejected") acts.push({ t: end, tool: "verify", text: `rejected ${devName(d, a.deviceId)} on ${j.title} · unpaid`, cls: "bad" });
      if (a.state === "lost") acts.push({ t: end, tool: "dispatch", text: `lost ${devName(d, a.deviceId)} on ${j.title}, rerouting`, cls: "bad" });
    }
    if (j.verification) {
      const last = Math.max(0, ...j.attempts.map((a) => a.startedAt + (a.metrics?.ms ?? 0)));
      acts.push({ t: last + 0.2, tool: "verify", text: `${j.verification.ok ? "✓" : "✗"} ${j.verification.method}: ${j.title}`, cls: j.verification.ok ? "ok" : "bad" });
    }
  }
  if (t.state === "synthesizing" || t.answer) acts.push({ t: t.finishedAt ?? s.now, tool: "answer", text: "writing the answer from verified results" });
  return acts.sort((a, b) => a.t - b.t);
}

function phase(t: TaskView, s: Snapshot): string {
  const jobs = t.jobs;
  const ok = jobs.filter((j) => j.state === "accepted").length;
  if (t.state === "failed") return "the task failed";
  if (t.state === "done" && !jobs.length) return `answered directly in ${(((t.finishedAt ?? s.now) - t.createdAt) / 1000).toFixed(1)}s`;
  if (t.state === "done") return `done in ${(((t.finishedAt ?? s.now) - t.createdAt) / 1000).toFixed(1)}s · ${ok}/${jobs.length} subtasks verified`;
  if (t.state === "synthesizing") return "writing the answer";
  if (!jobs.length) return t.notes.length ? "planning the work" : "reading the question";
  const running = jobs.filter((j) => j.state === "running").length;
  const verifying = jobs.filter((j) => j.state === "verifying").length;
  const devices = new Set(jobs.flatMap((j) => j.attempts.filter((a) => a.state === "running").map((a) => a.deviceId))).size;
  if (running) return `running ${running} of ${jobs.length} subtasks on ${devices} device${devices === 1 ? "" : "s"}`;
  if (verifying) return `verifying ${verifying} result${verifying === 1 ? "" : "s"} · ${ok}/${jobs.length} ok`;
  return `choosing compute for ${jobs.length} subtasks`;
}

function computeChips(t: TaskView): string {
  const seen = new Map<string, string>();
  for (const j of t.jobs)
    for (const a of j.attempts) {
      const prev = seen.get(a.deviceId);
      const st = a.state === "running" ? "run" : a.state === "accepted" || a.state === "submitted" ? "ok" : "bad";
      if (!prev || st === "run") seen.set(a.deviceId, st);
    }
  if (!seen.size) return "";
  return `<div class="chips">${[...seen]
    .map(([id, st]) => {
      const d = devById.get(id);
      const color = d ? kindInfo(d.caps.kind).color : "#9fc4ff";
      return `<button type="button" class="chip ${st}" data-dev="${esc(id)}" style="--c:${color}"><i></i>${esc(d?.caps.name ?? id)}</button>`;
    })
    .join("")}</div>`;
}

function actRow(a: Act): string {
  return `<li class="${a.cls ?? ""}"><span class="tool">${esc(a.tool)}</span><span class="txt">${esc(a.text)}</span><time>${clock(a.t)}</time></li>`;
}

function renderChat(s: Snapshot) {
  const thread = $("thread");
  const nearBottom = thread.scrollHeight - thread.scrollTop - thread.clientHeight < 60;
  const tasks = s.tasks.slice().sort((a, b) => a.createdAt - b.createdAt).slice(-6);
  const model = tasks.flatMap((t) => t.notes).find((n) => n.text.startsWith("planning with "));
  const who = `<div class="who"><b>${esc(PRODUCT_NAME)}</b><span>${esc(model ? model.text.replace("planning with ", "") : "Claude")} + the pool</span></div>`;
  if (!tasks.length) {
    thread.innerHTML = `<div class="msg bot">${who}<p class="intro">Ask the pool anything. I plan with Claude, split the work across the phones and Macs in the galaxy, check every result, and pay each device that got it right.</p></div>`;
  } else {
    thread.innerHTML = tasks
      .map((t) => {
        const acts = activity(t, s);
        const open = expanded.has(t.id);
        const live = t.state !== "done" && t.state !== "failed";
        const shown = open ? acts : acts.slice(-4);
        const online = s.devices.filter((d) => d.online);
        const computeList = open
          ? `<pre class="compute">${online
              .map((d) => {
                const llm = d.caps.llm ? `${d.caps.llm.model} (${d.caps.llm.tier}, ${Math.round(d.caps.llm.tokPerSec)} tok/s)` : "no LLM";
                const gpu = d.caps.gpu ? ` · GPU ${d.caps.gpu.name}` : "";
                return `<span class="k">→</span> ${esc(devName(d, d.id))}  <span class="d">${esc(llm + gpu)} · ${d.currentJobId ? "busy" : d.status.state}</span>`;
              })
              .join("\n")}</pre>`
          : "";
        const c = t.cost;
        const cost =
          t.state === "done" || c.providerMicros
            ? `<div class="cost"><span>paid to devices <b>${credits(c.providerMicros)} cr</b></span><span>platform fee <b>${credits(c.platformMicros)} cr</b></span><span>orchestrator <b>${usd(c.orchestratorMicros)}</b></span><span>frontier API <b>${usd(c.frontierEquivMicros)}</b></span></div>`
            : "";
        const body = t.answer ? `<div class="answer">${markdown(t.answer)}</div>` : t.error ? `<div class="answer failed"><h2>Task failed</h2><p>${esc(t.error)}</p></div>` : "";
        return `<div class="msg user"><p>${esc(t.prompt)}</p></div>
          <div class="msg bot${live ? " live" : ""}">${who}
            <div class="phase"><i></i>${esc(phase(t, s))}</div>
            ${computeChips(t)}
            ${acts.length ? `<ol class="acts">${shown.map(actRow).join("")}</ol>` : ""}
            ${acts.length > 4 || t.jobs.length ? `<button type="button" class="more" data-task="${esc(t.id)}">${open ? "hide activity" : `show full activity · ${acts.length} steps`}</button>` : ""}
            ${computeList}
            ${body}${cost}
          </div>`;
      })
      .join("");
  }
  const newest = tasks[tasks.length - 1]?.id ?? "";
  if (nearBottom || newest !== lastTaskId) thread.scrollTop = thread.scrollHeight;
  lastTaskId = newest;
  $("wallet").textContent = `wallet ${usd(s.wallet.balanceMicros)} · Creem`;
}

$("thread").addEventListener("click", (e) => {
  const el = (e.target as HTMLElement).closest("button");
  if (!el) return;
  if (el.dataset.task) {
    const id = el.dataset.task;
    if (expanded.has(id)) expanded.delete(id);
    else expanded.add(id);
    if (state) renderChat(state);
  } else if (el.dataset.dev) {
    pinnedId = pinnedId === el.dataset.dev ? "" : el.dataset.dev;
    renderCard();
  }
});

function inline(s: string): string {
  return esc(s)
    .replace(/\*\*(.+?)\*\*/g, "<b>$1</b>")
    .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
}

function markdown(md: string): string {
  const lines = md.split("\n");
  let html = `<h2>${inline((lines.shift() ?? "").replace(/^#+ /, ""))}</h2>`;
  let inList = false;
  for (const raw of lines) {
    const line = raw.trim();
    const item = /^[-*] (.*)/.exec(line);
    if (item) {
      if (!inList) html += "<ul>";
      inList = true;
      html += `<li>${inline(item[1]!)}</li>`;
      continue;
    }
    if (inList) html += "</ul>";
    inList = false;
    if (!line) continue;
    html += /^#+ /.test(line) ? `<div class="src">${inline(line.replace(/^#+ /, ""))}</div>` : `<p>${inline(line)}</p>`;
  }
  return html + (inList ? "</ul>" : "");
}

// ---------- galaxy ----------
const sky = new Sky($("sky") as unknown as HTMLCanvasElement, () => {
  const r = $("galaxy").getBoundingClientRect();
  return { starX: r.left + r.width / 2, starY: r.top + r.height * CORE_Y, horizonFromBottom: 0.07, shade: 0 };
});
const canvas = $("galaxy") as unknown as HTMLCanvasElement;
const ctx = canvas.getContext("2d")!;
const textCanvas = $("galaxy-text") as unknown as HTMLCanvasElement;
const tctx = textCanvas.getContext("2d")!;
type Fx = { glow: number; flare: number; bad: number; born: number; x: number; y: number };
const fx = new Map<string, Fx>();
const floats: { x: number; y: number; text: string; t0: number; color: string }[] = [];

function fxOf(id: string): Fx {
  let f = fx.get(id);
  if (!f) fx.set(id, (f = { glow: 0, flare: 0, bad: 0, born: performance.now(), x: 0, y: 0 }));
  return f;
}

function layout(w: number, h: number) {
  const online = (state?.devices ?? []).filter((d) => d.online);
  const scale = Math.min(w, h) / 620;
  for (const k of KINDS) {
    const group = online.filter((d) => d.caps.kind === k.kind).sort((a, b) => a.joinedAt - b.joinedAt);
    group.forEach((d, i) => {
      const f = fxOf(d.id);
      const r = i === 0 ? 0 : (16 + 15 * Math.sqrt(i)) * scale;
      const a = i * 2.39996 + k.at[0] * 7;
      f.x = k.at[0] * w + Math.cos(a) * r;
      f.y = k.at[1] * h + Math.sin(a) * r * 0.8;
    });
  }
  return online;
}

// pixel layer: one cell per dotCssPx, ordered-dithered with the same blue noise as the worker sky
let cols = 0;
let rows = 0;
let img: ImageData | null = null;
let cells = new Uint32Array(0);
const packed = new Map<string, number>();
function pack(hex: string): number {
  let v = packed.get(hex);
  if (v === undefined) {
    const n = parseInt(hex.slice(1), 16);
    v = (0xff << 24) | ((n & 0xff) << 16) | (n & 0xff00) | ((n >> 16) & 0xff);
    v >>>= 0;
    packed.set(hex, v);
  }
  return v;
}
function plot(x: number, y: number, c: number) {
  if (x >= 0 && y >= 0 && x < cols && y < rows) cells[y * cols + x] = c;
}
function dither(x: number, y: number, tone: number, c: number) {
  if (tone > 0 && threshold(x, y) < tone) plot(x, y, c);
}
function block(cx: number, cy: number, size: number, c: number) {
  const o = Math.floor(size / 2);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) plot(cx - o + x, cy - o + y, c);
}
function halo(cx: number, cy: number, radius: number, gain: number, c: number) {
  const R = Math.ceil(radius);
  for (let y = -R; y <= R; y++)
    for (let x = -R; x <= R; x++) {
      const d = Math.hypot(x, y);
      if (d <= radius) dither(cx + x, cy + y, gain * Math.exp((-3 * d) / radius), c);
    }
}
function ring(cx: number, cy: number, radius: number, gain: number, c: number) {
  const steps = Math.max(12, Math.ceil(radius * 6.3));
  for (let i = 0; i < steps; i++) {
    const a = (i / steps) * Math.PI * 2;
    const x = Math.round(cx + Math.cos(a) * radius);
    const y = Math.round(cy + Math.sin(a) * radius);
    dither(x, y, gain, c);
  }
}
function spikes(cx: number, cy: number, len: number, gain: number, c: number) {
  for (let i = 1; i <= len; i++) {
    const tone = gain * (1 - i / (len + 1));
    dither(cx + i, cy, tone, c);
    dither(cx - i, cy, tone, c);
    dither(cx, cy + i, tone, c);
    dither(cx, cy - i, tone, c);
  }
}

function label(text: string, x: number, y: number, color: string, font: string, alpha = 1) {
  tctx.globalAlpha = alpha;
  tctx.font = font;
  tctx.fillStyle = "#050a24";
  tctx.fillText(text, Math.round(x) + 2, Math.round(y) + 2);
  tctx.fillStyle = color;
  tctx.fillText(text, Math.round(x), Math.round(y));
}

const MONO = "ui-monospace, \"SF Mono\", SFMono-Regular, Menlo, \"Roboto Mono\", monospace";
const WORDS = "-apple-system, BlinkMacSystemFont, \"SF Pro Text\", system-ui, \"Segoe UI\", Roboto, sans-serif";

function draw(now: number) {
  sky.tick(now);
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  const c = Math.max(1, Math.ceil(w / dotCssPx));
  const r = Math.max(1, Math.ceil(h / dotCssPx));
  if (c !== cols || r !== rows || !img) {
    cols = canvas.width = c;
    rows = canvas.height = r;
    img = ctx.createImageData(cols, rows);
    cells = new Uint32Array(img.data.buffer);
  }
  const dpr = Math.min(2, devicePixelRatio || 1);
  if (textCanvas.width !== Math.round(w * dpr) || textCanvas.height !== Math.round(h * dpr)) {
    textCanvas.width = Math.round(w * dpr);
    textCanvas.height = Math.round(h * dpr);
  }
  tctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  tctx.clearRect(0, 0, w, h);
  tctx.textAlign = "center";
  cells.fill(0);
  const t = now / 1000;
  const cell = (v: number) => Math.round(v / dotCssPx);

  const online = layout(w, h);
  const task = currentTask();
  const cx = w / 2;
  const cy = h * CORE_Y;
  const thinking = !!task && (task.state === "planning" || task.state === "synthesizing");
  const working = online.some((d) => d.currentJobId);
  sky.setBusy(thinking || working);

  // cluster labels
  for (const k of KINDS) {
    const n = online.filter((d) => d.caps.kind === k.kind).length;
    label(`${k.label.toUpperCase()} · ${n}`, k.at[0] * w, k.at[1] * h - Math.min(w, h) * 0.13, n ? k.color : "rgba(244,248,255,.3)", `600 12px ${MONO}`, n ? 0.9 : 1);
  }

  // beams: dashed cell lines with packets travelling to each busy device
  const ccx = cell(cx);
  const ccy = cell(cy);
  for (const d of online) {
    const f = fxOf(d.id);
    f.glow += ((d.currentJobId ? 1 : 0) - f.glow) * 0.08;
    if (f.glow < 0.02) continue;
    const col = pack(kindInfo(d.caps.kind).color);
    const tx = cell(f.x);
    const ty = cell(f.y);
    const n = Math.max(Math.abs(tx - ccx), Math.abs(ty - ccy));
    const march = Math.floor(t * 12);
    for (let i = 0; i <= n; i++) {
      if ((i + march) % 6 > 2) continue;
      dither(Math.round(ccx + ((tx - ccx) * i) / n), Math.round(ccy + ((ty - ccy) * i) / n), 0.8 * f.glow, col);
    }
    for (let p = 0; p < 2; p++) {
      const q = (t * 0.6 + p * 0.5 + (d.joinedAt % 1000) / 1000) % 1;
      if (f.glow > 0.4) block(Math.round(ccx + (tx - ccx) * q), Math.round(ccy + (ty - ccy) * q), 2, pack("#f4f8ff"));
    }
  }

  // orchestrator core: the sky draws the star; add a stepped pulse ring while thinking
  if (thinking) {
    const phase = Math.floor(t * 6) % 6;
    ring(ccx, ccy, 14 + phase * 3, 0.9 - phase * 0.13, pack("#9fc4ff"));
  }
  label("ORCHESTRATOR", cx, cy + 52, "#f4f8ff", `700 13px ${MONO}`);
  label(task ? task.state : "idle", cx, cy + 68, "rgba(244,248,255,.6)", `12px ${MONO}`);

  // stars
  for (const d of online) {
    const f = fxOf(d.id);
    const color = kindInfo(d.caps.kind).color;
    const col = pack(color);
    const age = Math.max(0, (now - f.born) / 1000);
    const birth = Math.min(1, age / 0.8);
    f.flare *= 0.965;
    f.bad *= 0.96;
    const big = d.caps.kind === "cloud" ? 1.8 : d.caps.kind === "mac" ? 1.25 : 1;
    const twinkle = Math.floor(t * 4 + (d.joinedAt % 7)) % 5 === 0 ? 0.7 : 1;
    const x = cell(f.x);
    const y = cell(f.y);
    const rad = (2.6 + 2.6 * f.glow + 3 * f.flare) * big * birth;
    if (age < 1.6) ring(x, y, (age * 40) / dotCssPx, 1 - age / 1.6, col);
    halo(x, y, (rad * (4 + 5 * f.glow + 8 * f.flare)) / dotCssPx, (0.35 + 0.6 * f.glow + 0.7 * f.flare) * twinkle, f.bad > 0.1 ? pack("#ff7a8a") : col);
    block(x, y, Math.max(1, Math.round((rad / dotCssPx) * 1.4)), pack("#f4f8ff"));
    if (f.glow > 0.3 || f.flare > 0.1) spikes(x, y, Math.round((rad * 4) / dotCssPx), Math.max(f.glow, f.flare), pack("#f4f8ff"));
    if (d.id === cardId()) {
      const box = Math.round(rad / dotCssPx) + 6;
      for (let i = -box; i <= box; i++) if (Math.abs(i) > box - 3) {
        plot(x + i, y - box, col); plot(x + i, y + box, col); plot(x - box, y + i, col); plot(x + box, y + i, col);
      }
    }
    label(devName(d, d.id).slice(0, 28), f.x, f.y + rad + 16, color, `11px ${MONO}`, 0.6 + 0.4 * f.glow);
    const job = d.currentJobId ? jobById.get(d.currentJobId) : undefined;
    if (job && f.glow > 0.2) label(`▸ ${job.title.slice(0, 34)}`, f.x, f.y - rad - 12, "#ffe7a6", `600 12px ${WORDS}`, f.glow);
  }

  for (let i = floats.length - 1; i >= 0; i--) {
    const fl = floats[i]!;
    const a = (now - fl.t0) / 1800;
    if (a >= 1) {
      floats.splice(i, 1);
      continue;
    }
    const stepped = Math.floor(a * 8) / 8;
    label(fl.text, fl.x, fl.y - 20 - stepped * 40, fl.color, `700 14px ${MONO}`, 1 - stepped);
  }
  tctx.globalAlpha = 1;
  ctx.putImageData(img!, 0, 0);
  placeCard(w, h);
  requestAnimationFrame(draw);
}
requestAnimationFrame(draw);

function onEvent(e: DashEvent) {
  if (e.type === "device.joined") fxOf(e.deviceId).born = performance.now();
  if (e.type === "job.accepted") {
    fxOf(e.deviceId).flare = 1.4;
    sky.flareUp();
  }
  if (e.type === "job.rejected") {
    const f = fxOf(e.deviceId);
    f.bad = 1;
    floats.push({ x: f.x, y: f.y, text: "rejected · unpaid", t0: performance.now(), color: "#ff7a8a" });
  }
  if (e.type === "paid") {
    const f = fxOf(e.deviceId);
    floats.push({ x: f.x, y: f.y, text: `+${credits(e.amountMicros)} cr`, t0: performance.now(), color: "#ffe7a6" });
  }
}

// ---------- device card (hover or click a star) ----------
let hoverId = "";
let pinnedId = "";
const card = $("device-card");
const cardId = () => (pinnedId && devById.get(pinnedId)?.online ? pinnedId : hoverId);

function jobPct(j: JobView): number {
  const done = j.attempts.filter((a) => a.state === "accepted" || a.state === "submitted").length;
  if (j.state === "accepted" || j.state === "failed") return 100;
  if (j.state === "verifying") return 85;
  return j.attempts.length ? Math.min(80, 25 + done * 30) : 5;
}

function renderCard() {
  const d = devById.get(cardId());
  if (!d || !d.online) {
    card.hidden = true;
    card.dataset.id = "";
    return;
  }
  const info = kindInfo(d.caps.kind);
  const job = d.currentJobId ? jobById.get(d.currentJobId) : undefined;
  const word = d.status.state === "away" ? "away" : job || d.currentJobId ? "working" : "ready";
  const llm = d.caps.llm;
  const platform = d.caps.platform
    .split(" · ")
    .filter((p) => !(llm && p.includes(llm.model)))
    .join(" · ");
  const cloud = d.caps.kind === "cloud";
  const specs = [
    d.caps.cores ? `<span><b>${d.caps.cores}</b>${cloud ? "parallel slots" : "CPU cores"}</span>` : "",
    d.caps.ramGb ? `<span><b>${d.caps.ramGb}</b>GB RAM</span>` : "",
    llm ? `<span><b>${Math.round(llm.tokPerSec)}</b>tok/s</span>` : "",
  ].join("");
  let work = `<div class="dc-idle">${word === "away" ? "away from the pool" : "ready for a subtask"}</div>`;
  if (job) {
    const a = job.attempts.find((x) => x.deviceId === d.id);
    const ms = a?.metrics?.ms ?? (a && a.state === "running" ? (state?.now ?? Date.now()) - a.startedAt : undefined);
    const ver = job.verification
      ? `<div class="why">${job.verification.ok ? "✓" : "✗"} ${esc(job.verification.method)}: ${esc(job.verification.detail.slice(0, 90))}</div>`
      : "";
    work = `<div class="dc-job"><div class="dc-jt"><span class="kind">${job.kind.toUpperCase()}</span><span>${esc(job.title)}</span></div>
      <div class="why">${a ? esc(a.state) : esc(job.state)}${a?.backup ? " (backup)" : ""}${ms !== undefined ? ` · ${(ms / 1000).toFixed(1)}s` : ""} · ${credits(job.priceMicros)} cr</div><div class="why">${esc(needs(job))} · ${(state?.devices ?? []).filter((x) => x.online && canRun(x, job.requires)).length} eligible</div>${ver}<div class="bar"><b style="width:${jobPct(job)}%"></b></div></div>`;
  } else if (d.currentJobId) {
    work = `<div class="dc-job"><div class="dc-jt"><span>${esc(d.currentJobId)}</span></div></div>`;
  }
  const battery = d.status.battery !== null ? `<span>${Math.round(d.status.battery * (d.status.battery <= 1 ? 100 : 1))}%${d.status.charging ? " ⚡" : ""}</span>` : "";
  card.style.setProperty("--c", info.color);
  card.innerHTML = `<div class="dc-top"><span class="kind">${esc(info.label.replace(/s$/, "").toUpperCase())}</span><b>${esc(d.caps.name)}</b><em class="dc-state ${word}"><i></i>${word}</em></div>
    ${d.owner && d.owner !== d.caps.name ? `<div class="dc-owner">${esc(d.owner)}</div>` : ""}
    ${platform ? `<div class="dc-platform">${esc(platform)}</div>` : ""}
    ${specs ? `<div class="dc-specs">${specs}</div>` : ""}
    ${llm ? `<div class="dc-line"><span>model</span>${esc(llm.model)} · ${esc(llm.tier)}</div>` : `<div class="dc-line"><span>model</span>no local LLM</div>`}
    ${d.caps.gpu ? `<div class="dc-line"><span>gpu</span>${esc(d.caps.gpu.name)}</div>` : ""}
    ${work}
    <div class="dc-foot"><span>earned <b>${credits(d.earnedMicros)} cr</b></span><span class="ok">✓ ${d.jobsAccepted}</span><span class="bad">✗ ${d.jobsRejected}</span>${battery}</div>`;
  card.hidden = false;
  card.dataset.id = d.id;
  card.classList.toggle("pinned", pinnedId === d.id);
}

function placeCard(w: number, h: number) {
  if (card.hidden) return;
  const f = fx.get(card.dataset.id ?? "");
  if (!f) return;
  const cw = card.offsetWidth;
  const ch = card.offsetHeight;
  let x = f.x + 24;
  if (x + cw > w - 12) x = f.x - 24 - cw;
  x = Math.max(12, Math.min(w - cw - 12, x));
  const y = Math.max(12, Math.min(h - ch - 12, f.y - ch / 2));
  card.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
}

function starAt(e: PointerEvent): string {
  const r = canvas.getBoundingClientRect();
  const x = e.clientX - r.left;
  const y = e.clientY - r.top;
  let best = "";
  let bestD = 26;
  for (const d of state?.devices ?? []) {
    if (!d.online) continue;
    const f = fx.get(d.id);
    if (!f) continue;
    const dist = Math.hypot(f.x - x, f.y - y);
    if (dist < bestD) {
      bestD = dist;
      best = d.id;
    }
  }
  return best;
}

const stage = $("stage");
stage.addEventListener("pointermove", (e) => {
  if (!(e.target instanceof HTMLCanvasElement)) return;
  const id = starAt(e);
  stage.classList.toggle("pointing", !!id);
  if (id !== hoverId) {
    hoverId = id;
    renderCard();
  }
});
stage.addEventListener("pointerleave", () => {
  hoverId = "";
  stage.classList.remove("pointing");
  renderCard();
});
stage.addEventListener("click", (e) => {
  if (!(e.target instanceof HTMLCanvasElement)) return;
  const id = starAt(e as PointerEvent);
  pinnedId = id && id !== pinnedId ? id : "";
  hoverId = id;
  renderCard();
});
addEventListener("keydown", (e) => {
  if (e.key === "Escape" && pinnedId) {
    pinnedId = "";
    renderCard();
  }
});

function apply(s: Snapshot) {
  state = s;
  devById.clear();
  for (const d of s.devices) devById.set(d.id, d);
  jobById.clear();
  for (const t of s.tasks) for (const j of t.jobs) jobById.set(j.id, j);
  renderHeader(s);
  renderChat(s);
  renderCard();
}

function connect() {
  const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws/dash`);
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data as string) as ServerToDash;
    if (msg.t === "snapshot") apply(msg.state);
    else onEvent(msg.event);
  };
  ws.onclose = () => setTimeout(connect, 1500);
}
fetch("/api/state").then((r) => r.json()).then((s: Snapshot) => state ?? apply(s)).catch(() => {});
connect();

const askInput = $("prompt-input") as HTMLTextAreaElement;
const askSend = $("ask-send") as HTMLButtonElement;
function fitAsk() {
  askInput.style.height = "auto";
  askInput.style.height = `${askInput.scrollHeight}px`;
}
askInput.addEventListener("input", fitAsk);

$("ask").addEventListener("submit", async (e) => {
  e.preventDefault();
  const prompt = askInput.value.trim();
  if (!prompt || askSend.disabled) return;
  askSend.disabled = true;
  askSend.textContent = "sending";
  $("ask-error").textContent = "";
  try {
    const r = await fetch("/api/tasks", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ prompt }) });
    if (!r.ok) $("ask-error").textContent = ((await r.json().catch(() => ({}))) as { error?: string }).error ?? `error ${r.status}`;
    else {
      askInput.value = "";
      fitAsk();
      askInput.blur();
    }
  } catch (err) {
    $("ask-error").textContent = String(err);
  } finally {
    askSend.disabled = false;
    askSend.textContent = "run";
  }
});
askInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    ($("ask") as HTMLFormElement).requestSubmit();
  }
});
