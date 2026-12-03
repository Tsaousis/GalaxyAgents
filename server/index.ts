import { join } from "node:path";
import { parseList } from "./api/v1";
import { DEFAULT_TIMING, startCoordinator } from "./coordinator";
import { createBilling } from "./creem/index";
import { createKernelToolchain } from "./gpu/index";
import { createKeenable } from "./keenable";
import { createOrchestrator } from "./orchestrator/index";
import { createVerdaCloud } from "./verda/index";

const repoRoot = join(import.meta.dir, "..");
const port = Number(process.env.PORT) || 8790;
const searchMode = process.env.KEENABLE_SEARCH_MODE === "realtime" ? "realtime" : "pro";
const leaseMs = (name: string, fallback: number) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};

if (!process.env.KEENABLE_API_KEY) console.warn("KEENABLE_API_KEY is not set: /k/search and /k/fetch will fail");

const web = createKeenable({ apiKey: process.env.KEENABLE_API_KEY ?? "", mode: searchMode });
const verda = process.env.VERDA_API_KEY
  ? createVerdaCloud({
      apiKey: process.env.VERDA_API_KEY,
      model: process.env.VERDA_MODEL || undefined,
      capacity: process.env.VERDA_CONCURRENCY ? Number(process.env.VERDA_CONCURRENCY) : undefined,
      timeoutMs: process.env.VERDA_CALL_TIMEOUT_MS ? Number(process.env.VERDA_CALL_TIMEOUT_MS) : undefined,
      hedgeAfterMs: process.env.VERDA_HEDGE_AFTER_MS ? Number(process.env.VERDA_HEDGE_AFTER_MS) : undefined,
    })
  : null;
if (!verda) console.warn("VERDA_API_KEY is not set: the guaranteed tier (Verda) is off");

const coordinator = startCoordinator({
  port,
  dbPath: process.env.DB_PATH || join(repoRoot, "data", "nightshift.sqlite"),
  publicUrl: process.env.PUBLIC_URL || `http://localhost:${port}`,
  webDist: process.env.WEB_DIST || join(repoRoot, "web", "dist"),
  web,
  toolchain: createKernelToolchain(),
  createOrchestrator,
  createBilling,
  seedWalletMicros: process.env.SEED_WALLET_MICROS ? Number(process.env.SEED_WALLET_MICROS) : undefined,
  timing: {
    leaseMs: {
      gpu: leaseMs("GPU_LEASE_MS", DEFAULT_TIMING.leaseMs.gpu),
      read: leaseMs("READ_LEASE_MS", DEFAULT_TIMING.leaseMs.read),
      research: leaseMs("RESEARCH_LEASE_MS", DEFAULT_TIMING.leaseMs.research),
    },
  },
  cloud: verda ? [verda] : [],
  cloudAfterMs: process.env.VERDA_AFTER_MS ? Number(process.env.VERDA_AFTER_MS) : undefined,
  api: { keys: parseList(process.env.API_KEYS), corsOrigins: parseList(process.env.API_CORS_ORIGINS) },
});

if (verda) {
  void verda.warmup().then((r) =>
    console.log(r.ok ? `verda warmup ${verda.inference.model}: ${r.ms}ms, ${r.tokPerSec} tok/s` : `verda warmup failed: ${r.error}`),
  );
}

function shutdown() {
  coordinator.stop();
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
