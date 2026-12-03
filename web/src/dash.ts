import qrcode from "qrcode-generator";
import type { DashEvent, DeviceKind, DeviceView, JobView, Requirements, ServerToDash, Snapshot, TaskView } from "../../shared/protocol";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const credits = (micros: number) => Math.round(micros).toLocaleString("en-US");
const usd = (micros: number) => `$${(micros / 1e6).toFixed(micros < 1e5 ? 4 : 2)}`;
const clock = (t: number) => new Date(t).toTimeString().slice(0, 8);

const KINDS: { kind: DeviceKind; label: string; color: string; at: [number, number] }[] = [
  { kind: "iphone", label: "iPhones", color: "#9fc4ff", at: [0.24, 0.27] },
  { kind: "ipad", label: "iPads", color: "#c9fff0", at: [0.76, 0.27] },
  { kind: "mac", label: "MacBooks", color: "#ffe7a6", at: [0.22, 0.72] },
  { kind: "web", label: "Browsers", color: "#c4b5ff", at: [0.78, 0.72] },
  { kind: "cloud", label: "Verda cloud", color: "#49e3b4", at: [0.5, 0.86] },
];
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
  const online = s.devices.filter((d) => d.online);
  const busy = online.filter((d) => d.currentJobId).length;
  const parts = KINDS.map((k) => [k.label, online.filter((d) => d.caps.kind === k.kind).length] as const)
    .filter(([, n]) => n > 0)
    .map(([l, n]) => `<span><b>${n}</b>${l}</span>`);
  $("stats").innerHTML =
    `<span><b>${online.length}</b>online</span><span class="hot"><b>${busy}</b>working</span>` +
    parts.join("") +
    `<span><b>${s.totals.jobsAccepted}</b>verified</span><span class="hot"><b>${credits(s.totals.paidToProvidersMicros)}</b>credits paid</span>`;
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

// ---------- left: orchestrator ----------
const STEPS = ["Understand the request", "Think & plan", "list_compute()", "Choose compute", "Run subtasks", "Verify results", "Write the answer"];
let notesTask = "";
let notesShown = 0;

function stepIndex(t: TaskView): { at: number; finished: boolean } {
  if (t.state === "done" || t.state === "failed") return { at: STEPS.length, finished: true };
  if (t.state === "synthesizing") return { at: 6, finished: false };
  const jobs = t.jobs;
  if (!jobs.length) return { at: t.notes.length ? 1 : 0, finished: false };
  const assigned = jobs.some((j) => j.attempts.length);
  if (!assigned) return { at: 3, finished: false };
  const open = jobs.some((j) => j.state === "running" || j.state === "queued");
  if (open) return { at: 4, finished: false };
  if (jobs.some((j) => j.state === "verifying")) return { at: 5, finished: false };
  return { at: t.state === "planning" ? 1 : 5, finished: false };
}

function renderLeft(s: Snapshot) {
  const t = currentTask();
  $("prompt").textContent = t ? t.prompt : "waiting for a question";
  const model = t?.notes.find((n) => n.text.startsWith("planning with "));
  $("orch-model").textContent = model ? model.text.replace("planning with ", "· ") : "· Claude";
  const { at } = t ? stepIndex(t) : { at: -1 };
  const counts: string[] = t
    ? ["", `${t.notes.length} notes`, `${s.devices.filter((d) => d.online).length} devices`, `${t.jobs.length} subtasks`,
       `${t.jobs.filter((j) => j.state === "running").length} running`, `${t.jobs.filter((j) => j.state === "accepted").length}/${t.jobs.length} ok`, ""]
    : [];
  $("steps").innerHTML = STEPS.map((name, i) => {
    const cls = i < at ? "done" : i === at ? "active" : "";
    return `<li class="${cls}"><i></i>${esc(name)}${t && i <= at && counts[i] ? `<small>${esc(counts[i]!)}</small>` : ""}</li>`;
  }).join("");

  const notes = $("notes");
  if (!t || t.id !== notesTask) {
    notes.innerHTML = "";
    notesTask = t?.id ?? "";
    notesShown = 0;
  }
  if (t) {
    for (; notesShown < t.notes.length; notesShown++) {
      const n = t.notes[notesShown]!;
      const li = document.createElement("li");
      li.innerHTML = `<time>${clock(n.t)}</time>${esc(n.text)}`;
      notes.appendChild(li);
      notes.scrollTop = notes.scrollHeight;
    }
  }

  const online = s.devices.filter((d) => d.online);
  const lines = online.map((d) => {
    const llm = d.caps.llm ? `${d.caps.llm.model} (${d.caps.llm.tier}, ${Math.round(d.caps.llm.tokPerSec)} tok/s)` : "no LLM";
    const gpu = d.caps.gpu ? ` · GPU ${d.caps.gpu.name}` : "";
    const st = d.currentJobId ? `<span class="busy">busy</span>` : `<span class="d">${d.status.state}</span>`;
    return `<span class="k">→</span> ${esc(kindInfo(d.caps.kind).label.replace(/s$/, ""))} <b>${esc(devName(d, d.id))}</b>\n   <span class="d">${esc(llm + gpu)}</span> · ${st}`;
  });
  $("compute").innerHTML = lines.length ? lines.join("\n") : `<span class="d">no devices online: open the join link on a phone</span>`;
}

// ---------- right: subtasks ----------
function renderRight(s: Snapshot) {
  const t = currentTask();
  const jobs = t?.jobs ?? [];
  $("job-count").textContent = jobs.length ? `· ${jobs.filter((j) => j.state === "accepted").length}/${jobs.length} verified` : "";
  const online = s.devices.filter((d) => d.online);
  $("jobs").innerHTML = jobs
    .map((j) => {
      const candidates = online.filter((d) => canRun(d, j.requires)).length;
      const first = j.attempts[0] ? devById.get(j.attempts[0].deviceId) : undefined;
      const color = first ? kindInfo(first.caps.kind).color : "#9fc4ff";
      const who = j.attempts
        .map((a) => {
          const d = devById.get(a.deviceId);
          const cls = a.state === "accepted" ? "ok" : a.state === "rejected" || a.state === "lost" ? "bad" : "run";
          const ms = a.metrics?.ms ?? (a.state === "running" ? s.now - a.startedAt : undefined);
          const c = d ? kindInfo(d.caps.kind).color : "#888";
          return `<div class="${cls}"><i style="background:${c}"></i>${esc(devName(d, a.deviceId))}${a.backup ? " (backup)" : ""} · ${a.state}<small>${ms !== undefined ? (ms / 1000).toFixed(1) + "s" : ""}</small></div>`;
        })
        .join("");
      const done = j.attempts.filter((a) => a.state === "accepted" || a.state === "submitted").length;
      const pct = j.state === "accepted" ? 100 : j.state === "failed" ? 100 : j.state === "verifying" ? 85 : j.attempts.length ? Math.min(80, 25 + done * 30) : 5;
      const ver = j.verification ? `<div class="why">${j.verification.ok ? "✓" : "✗"} ${esc(j.verification.method)}: ${esc(j.verification.detail.slice(0, 120))}</div>` : "";
      return `<div class="job" style="--c:${color}"><div class="top"><span class="kind">${j.kind.toUpperCase()}</span><span class="title">${esc(j.title)}</span><span class="state ${j.state}">${j.state}</span></div>
        <div class="why">${esc(needs(j))} · ${candidates} eligible · ${credits(j.priceMicros)} cr</div>${who}${ver}<div class="bar"><b style="width:${pct}%"></b></div></div>`;
    })
    .join("") || `<div class="why">subtasks appear here once the orchestrator plans them</div>`;

  const c = t?.cost;
  $("money").innerHTML = c
    ? `<span>paid to devices</span><b>${credits(c.providerMicros)} cr</b><span>platform fee</span><b>${credits(c.platformMicros)} cr</b><span>orchestrator (Claude)</span><b>${usd(c.orchestratorMicros)}</b><span>same work on a frontier API</span><b>${usd(c.frontierEquivMicros)}</b><span>requester wallet</span><b>${usd(s.wallet.balanceMicros)}</b>`
    : `<span>requester wallet</span><b>${usd(s.wallet.balanceMicros)}</b>`;

  const answer = $("answer");
  const key = t?.answer ? `${t.id}:${t.answer.length}` : t?.error ? `${t.id}:err` : "";
  if (answer.dataset.key !== key) {
    answer.dataset.key = key;
    answer.innerHTML = t?.answer ? markdown(t.answer) : t?.error ? `<h2>Task failed</h2>${esc(t.error)}` : "";
  }
}

function inline(s: string): string {
  return esc(s)
    .replace(/\*\*(.+?)\*\*/g, "<b>$1</b>")
    .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
}

function markdown(md: string): string {
  const lines = md.split("\n");
  let html = `<h2>${inline(lines.shift() ?? "")}</h2>`;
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
const canvas = $("galaxy") as unknown as HTMLCanvasElement;
const ctx = canvas.getContext("2d")!;
type Fx = { glow: number; flare: number; bad: number; born: number; x: number; y: number };
const fx = new Map<string, Fx>();
const floats: { x: number; y: number; text: string; t0: number; color: string }[] = [];
const dust = Array.from({ length: 260 }, (_, i) => ({ x: Math.random(), y: Math.random(), r: Math.random() * 1.1 + 0.2, p: i }));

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

function draw(now: number) {
  const dpr = Math.min(2, devicePixelRatio || 1);
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  const t = now / 1000;

  // aurora ribbons
  for (let b = 0; b < 3; b++) {
    const g = ctx.createLinearGradient(0, 0, 0, h);
    g.addColorStop(0, "rgba(73,227,180,0)");
    g.addColorStop(0.5, `rgba(${b === 1 ? "90,140,255" : "73,227,180"},${0.05 + 0.02 * Math.sin(t * 0.4 + b)})`);
    g.addColorStop(1, "rgba(73,227,180,0)");
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.moveTo(0, h * (0.25 + b * 0.12));
    for (let x = 0; x <= w; x += 24) ctx.lineTo(x, h * (0.25 + b * 0.12) + Math.sin(x / 140 + t * 0.3 + b * 2) * 40);
    ctx.lineTo(w, h * (0.45 + b * 0.12));
    for (let x = w; x >= 0; x -= 24) ctx.lineTo(x, h * (0.45 + b * 0.12) + Math.sin(x / 170 - t * 0.25 + b) * 30);
    ctx.fill();
  }
  for (const d of dust) {
    ctx.globalAlpha = 0.25 + 0.25 * Math.sin(t * 1.3 + d.p);
    ctx.fillStyle = "#cfe0ff";
    ctx.fillRect(d.x * w, d.y * h, d.r, d.r);
  }
  ctx.globalAlpha = 1;

  const online = layout(w, h);
  const task = currentTask();
  const cx = w / 2;
  const cy = h * 0.5;
  const thinking = task && (task.state === "planning" || task.state === "synthesizing");

  // cluster labels
  ctx.font = "600 12px ui-monospace, Menlo, monospace";
  ctx.textAlign = "center";
  for (const k of KINDS) {
    const n = online.filter((d) => d.caps.kind === k.kind).length;
    ctx.fillStyle = n ? k.color : "rgba(244,248,255,.18)";
    ctx.globalAlpha = n ? 0.75 : 1;
    ctx.fillText(`${k.label.toUpperCase()} · ${n}`, k.at[0] * w, k.at[1] * h - Math.min(w, h) * 0.13);
  }
  ctx.globalAlpha = 1;

  // beams
  for (const d of online) {
    const f = fxOf(d.id);
    f.glow += ((d.currentJobId ? 1 : 0) - f.glow) * 0.08;
    if (f.glow < 0.02) continue;
    const col = kindInfo(d.caps.kind).color;
    ctx.strokeStyle = col;
    ctx.globalAlpha = 0.35 * f.glow;
    ctx.lineWidth = 1.2;
    ctx.setLineDash([4, 6]);
    ctx.lineDashOffset = -t * 30;
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(f.x, f.y);
    ctx.stroke();
    ctx.setLineDash([]);
    for (let p = 0; p < 2; p++) {
      const q = (t * 0.6 + p * 0.5 + (d.joinedAt % 1000) / 1000) % 1;
      ctx.globalAlpha = f.glow;
      ctx.fillStyle = "#fff";
      ctx.beginPath();
      ctx.arc(cx + (f.x - cx) * q, cy + (f.y - cy) * q, 2, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  ctx.globalAlpha = 1;

  // orchestrator core
  const pulse = thinking ? 0.5 + 0.5 * Math.sin(t * 5) : 0.3;
  const core = ctx.createRadialGradient(cx, cy, 0, cx, cy, 46 + pulse * 18);
  core.addColorStop(0, "rgba(255,255,255,.95)");
  core.addColorStop(0.25, "rgba(159,196,255,.6)");
  core.addColorStop(1, "rgba(159,196,255,0)");
  ctx.fillStyle = core;
  ctx.beginPath();
  ctx.arc(cx, cy, 64, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = "#f4f8ff";
  ctx.font = "700 13px ui-monospace, Menlo, monospace";
  ctx.fillText("ORCHESTRATOR", cx, cy + 52);
  ctx.font = "12px ui-monospace, Menlo, monospace";
  ctx.fillStyle = "rgba(244,248,255,.6)";
  ctx.fillText(task ? task.state : "idle", cx, cy + 68);

  // stars
  for (const d of online) {
    const f = fxOf(d.id);
    const col = kindInfo(d.caps.kind).color;
    const age = Math.max(0, (now - f.born) / 1000);
    const birth = Math.min(1, age / 0.8);
    f.flare *= 0.965;
    f.bad *= 0.96;
    const big = d.caps.kind === "cloud" ? 1.8 : d.caps.kind === "mac" ? 1.25 : 1;
    const twinkle = 0.75 + 0.25 * Math.sin(t * 2.2 + d.joinedAt);
    const r = (2.6 + 2.6 * f.glow + 3 * f.flare) * big * birth;
    if (age < 1.6) {
      ctx.strokeStyle = col;
      ctx.globalAlpha = 1 - age / 1.6;
      ctx.beginPath();
      ctx.arc(f.x, f.y, age * 40, 0, Math.PI * 2);
      ctx.stroke();
    }
    const halo = ctx.createRadialGradient(f.x, f.y, 0, f.x, f.y, r * (4 + 5 * f.glow + 8 * f.flare));
    halo.addColorStop(0, f.bad > 0.1 ? "#ff7a8a" : col);
    halo.addColorStop(1, "rgba(0,0,0,0)");
    ctx.globalAlpha = (0.25 + 0.6 * f.glow + 0.7 * f.flare) * twinkle;
    ctx.fillStyle = halo;
    ctx.beginPath();
    ctx.arc(f.x, f.y, r * (4 + 5 * f.glow + 8 * f.flare), 0, Math.PI * 2);
    ctx.fill();
    ctx.globalAlpha = (0.45 + 0.55 * Math.max(f.glow, f.flare)) * twinkle;
    ctx.fillStyle = "#fff";
    ctx.beginPath();
    ctx.arc(f.x, f.y, r, 0, Math.PI * 2);
    ctx.fill();
    if (f.glow > 0.3 || f.flare > 0.1) {
      ctx.globalAlpha = 0.9 * f.glow;
      ctx.strokeStyle = "#fff";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(f.x - r * 4, f.y);
      ctx.lineTo(f.x + r * 4, f.y);
      ctx.moveTo(f.x, f.y - r * 4);
      ctx.lineTo(f.x, f.y + r * 4);
      ctx.stroke();
    }
    ctx.globalAlpha = 0.55 + 0.45 * f.glow;
    ctx.fillStyle = col;
    ctx.font = "11px ui-monospace, Menlo, monospace";
    ctx.textAlign = "center";
    ctx.fillText(devName(d, d.id).slice(0, 28), f.x, f.y + r + 16);
    const job = d.currentJobId ? jobById.get(d.currentJobId) : undefined;
    if (job && f.glow > 0.2) {
      ctx.globalAlpha = f.glow;
      ctx.fillStyle = "#ffe7a6";
      ctx.font = "600 12px -apple-system, system-ui, sans-serif";
      ctx.fillText(`▸ ${job.title.slice(0, 34)}`, f.x, f.y - r - 12);
    }
  }
  ctx.globalAlpha = 1;

  for (let i = floats.length - 1; i >= 0; i--) {
    const fl = floats[i]!;
    const a = (now - fl.t0) / 1800;
    if (a >= 1) {
      floats.splice(i, 1);
      continue;
    }
    ctx.globalAlpha = 1 - a;
    ctx.fillStyle = fl.color;
    ctx.font = "700 14px ui-monospace, Menlo, monospace";
    ctx.fillText(fl.text, fl.x, fl.y - 20 - a * 40);
  }
  ctx.globalAlpha = 1;
  requestAnimationFrame(draw);
}
requestAnimationFrame(draw);

function onEvent(e: DashEvent) {
  if (e.type === "device.joined") fxOf(e.deviceId).born = performance.now();
  if (e.type === "job.accepted") fxOf(e.deviceId).flare = 1.4;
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

function apply(s: Snapshot) {
  state = s;
  devById.clear();
  for (const d of s.devices) devById.set(d.id, d);
  jobById.clear();
  for (const t of s.tasks) for (const j of t.jobs) jobById.set(j.id, j);
  renderHeader(s);
  renderLeft(s);
  renderRight(s);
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

$("ask").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = $("prompt-input") as HTMLTextAreaElement;
  const prompt = input.value.trim();
  if (!prompt) return;
  const button = $("ask").querySelector("button")!;
  button.disabled = true;
  $("ask-error").textContent = "";
  try {
    const r = await fetch("/api/tasks", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ prompt }) });
    if (!r.ok) $("ask-error").textContent = ((await r.json().catch(() => ({}))) as { error?: string }).error ?? `error ${r.status}`;
    else input.value = "";
  } finally {
    button.disabled = false;
  }
});
($("prompt-input") as HTMLTextAreaElement).addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    ($("ask") as HTMLFormElement).requestSubmit();
  }
});
