import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { CREDITS_PER_MICRO, type LedgerApi, type LedgerEntry, type Micros } from "../../shared/protocol";
import { PRODUCT_NAME } from "../brand";
import { CreemError, createClient, type CreemClient } from "./client";
import {
  EARNINGS_BUCKET,
  JOBS_METER,
  JOB_EVENT,
  METERS,
  PACKS,
  PLATFORM_ACCOUNT,
  PLATFORM_BUCKET,
  SPEND_BUCKET,
  SPEND_METER,
  WEBHOOK_EVENTS,
  findPack,
  packCredits,
  productBody,
  productExternalId,
  type Pack,
} from "./catalog";
import { returnPage } from "./page";
import { CREDITS_PER_USD, CREDIT_UNIT, RATE_LABEL, both, creemAmount, creditsToMicros, fmtCredits, fmtUsdFromMicros, fromCreem, num, readCredits, toCredits } from "./units";

export interface BillingDeps {
  ledger: LedgerApi;
  publicUrl: string;
  requesterAccount: string;
  onTopup(amountMicros: Micros): void;
}

export interface BillingRequestContext {
  local: boolean;
}

export interface Billing {
  handle(req: Request, url: URL, ctx?: BillingRequestContext): Promise<Response | null>;
  onCharge(account: string, amountMicros: Micros, ref: string): void;
}

interface Charge {
  account: string;
  amount: Micros;
  ref: string;
  t: number;
}

interface UsageEvent {
  name: string;
  customer_id: string;
  event_id: string;
  timestamp: string;
  properties: Record<string, string | number>;
}

interface TxEntry {
  account_id: string;
  side: "debit" | "credit";
  amount: string;
}

interface Batch {
  key: string;
  account: string;
  walletId: string;
  charges: Charge[];
  entries: TxEntry[];
  deltas: Map<string, Micros>;
  debit: Micros;
  providerMicros: Micros;
  platformMicros: Micros;
  providers: number;
  usage: UsageEvent[];
  attempts: number;
  synced: boolean;
}

interface Hook {
  id: string;
  secret: string;
}

const SETTLE_MS = Number(process.env.CREEM_SETTLE_MS ?? 2000);
const RELAY_MS = Number(process.env.CREEM_RELAY_MS ?? 2000);
const PROVIDER_WAIT_MS = 300;
const MAX_BATCH = 250;
const TOPUP_RECONCILE_MS = [8_000, 30_000];

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function slug(account: string): string {
  const s = account.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "account";
  const h = createHash("sha256").update(account).digest("hex").slice(0, 6);
  return `${s}-${h}`;
}

function safeEqualHex(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function signWebhook(body: string, secret: string): string {
  return createHmac("sha256", secret).update(body).digest("hex");
}

function idOf(v: any): string | undefined {
  if (!v) return undefined;
  if (typeof v === "string") return v;
  if (typeof v === "object" && typeof v.id === "string") return v.id;
  return undefined;
}

function later(ms: number, fn: () => void) {
  const t = setTimeout(fn, ms);
  (t as any).unref?.();
}

export function createBilling(deps: BillingDeps): Billing {
  const key = process.env.CREEM_API_KEY?.trim() || "";
  const client: CreemClient | null = key ? createClient(key) : null;
  const productIds = new Map<string, string>();
  const meterIds = new Map<string, string>();
  const customers = new Map<string, Promise<string>>();
  const wallets = new Map<string, Promise<string>>();
  const refSeq = new Map<string, number>();
  const consumed = new Set<string>();
  const mirrored = new Set<string>();
  const reconcileQueue = new Set<string>();
  const recentEvents: { id: string; type: string; source: string; at: number; note?: string }[] = [];
  const relayAttempts = new Map<string, number>();
  let queue: Charge[] = [];
  let usageQueue: UsageEvent[] = [];
  let batch: Batch | null = null;
  let flushing = false;
  let polling = false;
  let relay: Hook | null = null;
  let httpHook: (Hook & { url: string }) | null = null;
  let timersStarted = false;
  let ready: Promise<void> | null = null;
  let initError: string | null = null;
  const stats = {
    queuedTotal: 0,
    settledJobs: 0,
    settledMicros: 0,
    settledCredits: 0,
    providerCredits: 0,
    platformCredits: 0,
    batches: 0,
    usageEvents: 0,
    syncs: 0,
    syncAdjustmentsCredits: 0,
    droppedBatches: 0,
    lastBatch: null as null | Record<string, unknown>,
    lastSync: null as null | Record<string, unknown>,
    lastError: null as null | string,
    relayDelivered: 0,
    relayLastPollAt: 0,
    relayLastError: null as null | string,
  };

  const log = (...a: unknown[]) => console.log("[creem]", ...a);

  function homeUrl(url?: URL): string {
    return deps.publicUrl || url?.origin || "/";
  }

  function notConfigured(): Response {
    return json(
      {
        error: "creem_not_configured",
        message: "CREEM_API_KEY is not set. Create a test store with POST https://test-api.creem.io/v1/sandboxes or copy a test key from the Creem dashboard. /api/billing/dev-topup still works.",
      },
      503,
    );
  }

  function pushEvent(id: string, type: string, source: string, note?: string) {
    recentEvents.unshift({ id, type, source, at: Date.now(), note });
    recentEvents.length = Math.min(recentEvents.length, 25);
  }

  async function ensureCustomer(account: string): Promise<string> {
    const existing = customers.get(account);
    if (existing) return existing;
    const p = (async () => {
      const email = `ns-${slug(account)}@example.com`;
      const name = account.slice(0, 100);
      try {
        const c = await client!.request("POST", "/v1/customers", { email, name, external_id: `ns:${account}`.slice(0, 255) });
        return c.id as string;
      } catch (e) {
        if (!(e instanceof CreemError) || e.status !== 409) throw e;
        const c = await client!.request("POST", "/v1/customers", { email, name });
        return c.id as string;
      }
    })();
    customers.set(account, p);
    p.catch(() => customers.delete(account));
    return p;
  }

  async function findWallet(customerId: string, name: string): Promise<string | undefined> {
    const list = await client!.request("GET", `/v1/customer-credits/accounts?customer_id=${customerId}&limit=100`);
    const hit = (list?.data ?? []).find((a: any) => String(a.name).toLowerCase() === name.toLowerCase());
    return hit?.id;
  }

  async function ensureWallet(account: string, name: string): Promise<string> {
    const k = `${account}|${name}`;
    const existing = wallets.get(k);
    if (existing) return existing;
    const p = (async () => {
      const customerId = await ensureCustomer(account);
      const found = await findWallet(customerId, name);
      if (found) return found;
      try {
        const a = await client!.request("POST", "/v1/customer-credits/accounts", { customer_id: customerId, name, unit_label: CREDIT_UNIT });
        return a.id as string;
      } catch (e) {
        const again = await findWallet(customerId, name);
        if (again) return again;
        throw e;
      }
    })();
    wallets.set(k, p);
    p.catch(() => wallets.delete(k));
    return p;
  }

  async function walletBalance(walletId: string): Promise<bigint> {
    const b = await client!.request("GET", `/v1/customer-credits/accounts/${walletId}/balance`);
    return readCredits(b?.balance ?? "0");
  }

  async function ensureCatalog() {
    for (const pack of PACKS) {
      const found = await client!.request("GET", `/v1/products/search?external_id=${encodeURIComponent(productExternalId(pack))}`);
      const cur = (found?.items ?? [])[0];
      const feats = (cur?.features ?? []).filter((f: any) => f.type === "customerCredits");
      const want = productBody(pack);
      const wantCredits = want.features[0]!.customer_credits;
      const cc = feats[0]?.customer_credits;
      const upToDate =
        cur &&
        cur.status === "active" &&
        cur.name === want.name &&
        cur.price === pack.priceCents &&
        cur.tax_mode === want.tax_mode &&
        feats.length === 1 &&
        cc?.amount === wantCredits.amount &&
        cc?.bucket_name === wantCredits.bucket_name &&
        cc?.unit_label === wantCredits.unit_label;
      if (upToDate) {
        productIds.set(pack.id, cur.id);
        continue;
      }
      const p = await client!.request("POST", "/v1/products", productBody(pack, feats[0]?.id));
      const after = (p.features ?? []).filter((f: any) => f.type === "customerCredits");
      if (after.length !== 1 || after[0]?.customer_credits?.amount !== wantCredits.amount) log(`warning: product ${pack.id} has ${after.length} credit features after update`);
      productIds.set(pack.id, p.id);
      const changed = (p.write_result?.changes ?? []).map((c: any) => c.path).join(", ");
      log(`product ${pack.id} ${p.write_result?.result ?? "ok"} ${p.id}${changed ? ` (${changed})` : ""}`);
    }
  }

  async function ensureMeters() {
    const listed = await client!.request("GET", "/v1/meters");
    const existing: any[] = listed?.items ?? listed?.data ?? [];
    for (const m of METERS) {
      const known = existing.find((x) => x.external_id === m.external_id);
      if (known) {
        meterIds.set(m.external_id, known.id);
        continue;
      }
      try {
        const r = await client!.request("POST", "/v1/meters", m);
        meterIds.set(m.external_id, r.id);
      } catch (e) {
        if (!(e instanceof CreemError) || e.status !== 409) throw e;
        const list = await client!.request("GET", "/v1/meters");
        const items: any[] = list?.items ?? list?.data ?? [];
        const hit =
          items.find((x) => x.external_id === m.external_id) ??
          items.find((x) => x.event_name === m.event_name && x.aggregation === m.aggregation);
        if (!hit) throw e;
        meterIds.set(m.external_id, hit.id);
      }
    }
  }

  async function listWebhooks(): Promise<any[]> {
    const r = await client!.request("GET", "/v1/webhooks");
    return r?.items ?? r?.data ?? [];
  }

  async function hookSecret(id: string, fromCreate?: string): Promise<string> {
    if (fromCreate) return fromCreate;
    const s = await client!.request("GET", `/v1/webhooks/${id}/secret`);
    return s.secret as string;
  }

  async function ensureWebhooks() {
    const hooks = await listWebhooks();
    if (process.env.CREEM_WEBHOOK_RELAY !== "0") {
      const name = process.env.CREEM_RELAY_NAME || "nightshift-relay";
      let hook = hooks.find((h) => h.delivery_mode === "cli" && h.name === name && h.status !== "disabled");
      let secret: string | undefined;
      if (!hook) {
        hook = await client!.request("POST", "/v1/webhooks", { delivery_mode: "cli", name, events: WEBHOOK_EVENTS });
        secret = hook.secret;
        log(`created webhook relay ${hook.id}`);
      }
      relay = { id: hook.id, secret: await hookSecret(hook.id, secret) };
    }
    const base = deps.publicUrl || "";
    if (base.startsWith("https://")) {
      const target = `${base.replace(/\/$/, "")}/api/billing/webhook`;
      for (const stale of hooks.filter((h) => h.name === "nightshift-http" && h.url !== target)) {
        await client!.request("DELETE", `/v1/webhooks/${stale.id}`).catch(() => {});
      }
      let hook = hooks.find((h) => h.url === target && h.status !== "disabled");
      let secret: string | undefined;
      if (!hook) {
        hook = await client!.request("POST", "/v1/webhooks", { url: target, delivery_mode: "http", name: "nightshift-http", events: WEBHOOK_EVENTS });
        secret = hook.secret;
        log(`registered webhook ${target}`);
      }
      httpHook = { id: hook.id, url: target, secret: await hookSecret(hook.id, secret) };
    }
  }

  function startTimers() {
    if (timersStarted) return;
    timersStarted = true;
    const a = setInterval(() => void flush(), SETTLE_MS);
    const b = setInterval(() => void pollRelay(), RELAY_MS);
    (a as any).unref?.();
    (b as any).unref?.();
  }

  function ensureReady(): Promise<void> {
    if (!client) return Promise.reject(new Error("creem_not_configured"));
    if (!ready) {
      ready = (async () => {
        await Promise.all([ensureCatalog(), ensureMeters(), ensureWallet(PLATFORM_ACCOUNT, PLATFORM_BUCKET), ensureWallet(deps.requesterAccount, SPEND_BUCKET)]);
        await ensureWebhooks();
        initError = null;
        trackMirror(deps.requesterAccount);
        startTimers();
        log(`ready (${client!.base}) packs=${productIds.size} meters=${meterIds.size} relay=${relay?.id ?? "off"} unit=${CREDIT_UNIT} x${CREDITS_PER_MICRO}/micro`);
      })();
      ready.catch((e) => {
        initError = errMsg(e);
        log("init failed:", initError);
        ready = null;
      });
    }
    return ready;
  }

  function mirrorBucket(account: string): string {
    if (account === PLATFORM_ACCOUNT) return PLATFORM_BUCKET;
    return deps.ledger.entries(account).some((e) => e.type === "provider_earn" || e.type === "payout") ? EARNINGS_BUCKET : SPEND_BUCKET;
  }

  function trackMirror(account: string) {
    if (mirrored.has(account) || account === PLATFORM_ACCOUNT) return;
    mirrored.add(account);
    reconcileQueue.add(account);
  }

  function unsettledMicros(account: string): Micros {
    let u = batch?.deltas.get(account) ?? 0;
    const refs = new Set<string>();
    for (const c of queue) {
      if (c.account === account) u -= c.amount;
      refs.add(c.ref);
    }
    if (refs.size) {
      for (const e of deps.ledger.entries(account)) {
        if (e.type === "provider_earn" && e.amountMicros > 0 && refs.has(e.ref) && !consumed.has(e.id)) u += e.amountMicros;
      }
    }
    return u;
  }

  async function reconcile(account: string, reason: string, bucket = mirrorBucket(account)): Promise<bigint> {
    const walletId = await ensureWallet(account, bucket);
    const target = toCredits(Math.max(0, deps.ledger.balance(account) - unsettledMicros(account)));
    const have = await walletBalance(walletId);
    const diff = target - have;
    if (diff === 0n) return 0n;
    const side = diff > 0n ? "credit" : "debit";
    const amount = (diff > 0n ? diff : -diff).toString();
    const tx = await client!.request("POST", `/v1/customer-credits/accounts/${walletId}/${side}`, {
      amount,
      reference: `ledger-sync:${reason}:${account}`.slice(0, 200),
      idempotency_key: `ns_sync_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`,
    });
    stats.syncs++;
    stats.syncAdjustmentsCredits += num(diff);
    stats.lastSync = { account, bucket, walletId, reason, side, credits: num(diff), transactionId: tx?.id ?? null, at: Date.now() };
    log(`ledger-sync ${account}/${bucket}: ${side} ${fmtCredits(diff > 0n ? diff : -diff)} (${reason})`);
    return diff;
  }

  function verifySignature(body: string, signature: string | null | undefined, secrets: string[]): boolean {
    if (!signature) return false;
    return secrets.some((s) => safeEqualHex(signWebhook(body, s), signature.trim()));
  }

  function knownSecrets(): string[] {
    return [process.env.CREEM_WEBHOOK_SECRET, httpHook?.secret, relay?.secret].filter((s): s is string => !!s);
  }

  function applyCheckout(chk: any, source: string) {
    if (!chk || chk.status !== "completed") return { applied: false, status: chk?.status ?? "unknown" };
    const checkoutId = String(chk.id);
    const meta = chk.metadata ?? {};
    const productId = idOf(chk.product);
    const pack: Pack | undefined = findPack(meta.packId) ?? PACKS.find((p) => productIds.get(p.id) === productId);
    const account = typeof meta.account === "string" && meta.account ? meta.account : deps.requesterAccount;
    const paidCents = Number(chk.order?.amount ?? chk.order?.sub_total ?? 0);
    const micros = pack?.creditMicros ?? Math.round(paidCents * 10_000);
    const ref = `creem:${checkoutId}`;
    const customerId = idOf(chk.customer);
    if (customerId) {
      const known = customers.get(account);
      if (!known) customers.set(account, Promise.resolve(customerId));
      else
        known
          .then((id) => {
            if (id !== customerId) {
              customers.set(account, Promise.resolve(customerId));
              wallets.delete(`${account}|${SPEND_BUCKET}`);
            }
          })
          .catch(() => {});
    }
    const duplicate = deps.ledger.entries(account).some((e) => e.type === "topup" && e.ref === ref);
    if (!duplicate && micros > 0) {
      deps.ledger.credit(account, micros, "topup", ref, `Creem ${pack ? pack.name + " pack" : "payment"} ${idOf(chk.order) ?? checkoutId}`);
      try {
        deps.onTopup(micros);
      } catch (e) {
        log("onTopup threw:", errMsg(e));
      }
      log(`topup ${fmtCredits(toCredits(micros))} -> ${account} via ${source} (${checkoutId})`);
      mirrored.add(account);
      for (const ms of TOPUP_RECONCILE_MS) later(ms, () => reconcileQueue.add(account));
    }
    return { applied: !duplicate, duplicate, account, creditMicros: micros, credits: num(toCredits(micros)), packId: pack?.id ?? null, checkoutId, orderId: idOf(chk.order) ?? null };
  }

  async function processEvent(evt: any, source: string): Promise<Record<string, unknown>> {
    const type = String(evt?.eventType ?? evt?.event_type ?? "");
    const obj = evt?.object ?? {};
    let result: Record<string, unknown> = { type };
    if (type === "checkout.completed") {
      result = { type, ...applyCheckout(obj, source) };
    } else if (type.startsWith("credits.")) {
      result = { type, account_id: obj.account_id, bucket: obj.bucket_name, credits: obj.amount_minor_units, balanceCredits: obj.balance_after_minor_units };
    } else if (type === "customer_credits.exhausted") {
      result = { type, customer_id: obj.customer_id, shortfallCredits: obj.shortfall_minor_units };
      log(`credits exhausted for ${obj.customer_id}, shortfall ${obj.shortfall_minor_units} credits`);
    } else if (type === "refund.created" || type === "dispute.created") {
      log(`${type} ${obj.id ?? ""}: review manually, ledger not changed`);
    }
    pushEvent(String(evt?.id ?? randomUUID()), type, source, result.applied === true ? "credited" : undefined);
    return result;
  }

  async function pollRelay() {
    if (polling || !relay || !client) return;
    polling = true;
    try {
      const res = await client.request("GET", `/v1/webhooks/${relay.id}/events/pending?limit=50`);
      for (const item of res?.items ?? []) {
        const headers: Record<string, string> = item.headers ?? {};
        const sig = headers["creem-signature"] ?? headers["Creem-Signature"];
        let status = 200;
        let body = "ok";
        if (!verifySignature(String(item.body), sig, [relay.secret])) {
          status = 401;
          body = "invalid signature";
        } else {
          try {
            body = JSON.stringify(await processEvent(JSON.parse(item.body), "relay"));
          } catch (e) {
            status = 500;
            body = errMsg(e);
          }
        }
        const tries = (relayAttempts.get(item.id) ?? 0) + 1;
        relayAttempts.set(item.id, tries);
        if (status >= 500 && tries < 5) continue;
        await client.request("POST", `/v1/webhooks/${relay.id}/events/${item.id}/ack`, { status_code: status, response_body: body.slice(0, 2000) });
        relayAttempts.delete(item.id);
        stats.relayDelivered++;
      }
      stats.relayLastPollAt = Date.now();
      stats.relayLastError = null;
    } catch (e) {
      stats.relayLastError = errMsg(e);
    } finally {
      polling = false;
    }
  }

  function providerShares(index: Map<string, LedgerEntry[]>, c: Charge, used: Set<string>): { account: string; amount: Micros }[] {
    const out: { account: string; amount: Micros }[] = [];
    let left = c.amount;
    for (const e of index.get(c.ref) ?? []) {
      if (left <= 0) break;
      if (e.type !== "provider_earn" || e.amountMicros <= 0 || consumed.has(e.id) || used.has(e.id)) continue;
      const share = Math.min(Math.round(e.amountMicros), left);
      used.add(e.id);
      if (share <= 0) continue;
      out.push({ account: e.account, amount: share });
      left -= share;
    }
    return out;
  }

  async function buildBatch(force: boolean): Promise<Batch | null> {
    if (!queue.length) return null;
    const now = Date.now();
    const index = new Map<string, LedgerEntry[]>();
    for (const e of deps.ledger.entries()) {
      if (e.type !== "provider_earn") continue;
      const arr = index.get(e.ref);
      if (arr) arr.push(e);
      else index.set(e.ref, [e]);
    }
    const account = queue[0]!.account;
    const take: Charge[] = [];
    const rest: Charge[] = [];
    for (const c of queue) {
      if (c.account !== account || take.length >= MAX_BATCH) {
        rest.push(c);
        continue;
      }
      const hasProvider = (index.get(c.ref) ?? []).some((e) => !consumed.has(e.id) && e.amountMicros > 0);
      if (!force && !hasProvider && now - c.t < PROVIDER_WAIT_MS) {
        rest.push(c);
        continue;
      }
      take.push(c);
    }
    if (!take.length) return null;
    queue = rest;
    const used = new Set<string>();
    const seq = new Map<string, number>();
    const credits = new Map<string, Micros>();
    const deltas = new Map<string, Micros>();
    const providerAccounts = new Set<string>();
    let debit = 0;
    let providerMicros = 0;
    const usage: UsageEvent[] = [];
    let walletId: string;
    try {
      const resolved = take.map((c) => ({ c, shares: providerShares(index, c, used) }));
      const provAccounts = [...new Set(resolved.flatMap((r) => r.shares.map((s) => s.account)))];
      const [w0, platformWallet, customerId, ...provIds] = await Promise.all([
        ensureWallet(account, SPEND_BUCKET),
        ensureWallet(PLATFORM_ACCOUNT, PLATFORM_BUCKET),
        ensureCustomer(account),
        ...provAccounts.map((a) => ensureWallet(a, EARNINGS_BUCKET)),
      ]);
      walletId = w0;
      const provWallets = new Map(provAccounts.map((a, i) => [a, provIds[i]!]));
      for (const { c, shares } of resolved) {
        const amount = c.amount;
        if (amount <= 0) continue;
        let provSum = 0;
        for (const s of shares) {
          const w = provWallets.get(s.account)!;
          credits.set(w, (credits.get(w) ?? 0) + s.amount);
          deltas.set(s.account, (deltas.get(s.account) ?? 0) + s.amount);
          providerAccounts.add(s.account);
          provSum += s.amount;
        }
        const platform = amount - provSum;
        if (platform > 0) credits.set(platformWallet, (credits.get(platformWallet) ?? 0) + platform);
        debit += amount;
        providerMicros += provSum;
        const n = (seq.get(c.ref) ?? refSeq.get(c.ref) ?? 0) + 1;
        seq.set(c.ref, n);
        usage.push({
          name: JOB_EVENT,
          customer_id: customerId,
          event_id: (n === 1 ? `job:${c.ref}` : `job:${c.ref}#${n}`).slice(0, 255),
          timestamp: new Date(c.t).toISOString(),
          properties: {
            credits: num(toCredits(amount)),
            provider_credits: num(toCredits(provSum)),
            platform_credits: num(toCredits(platform)),
            micros: amount,
            ref: c.ref.slice(0, 200),
          },
        });
      }
    } catch (e) {
      queue = take.concat(queue);
      throw e;
    }
    for (const id of used) consumed.add(id);
    for (const [r, n] of seq) refSeq.set(r, n);
    if (debit <= 0) return null;
    deltas.set(account, (deltas.get(account) ?? 0) - debit);
    const entries: TxEntry[] = [{ account_id: walletId, side: "debit", amount: creemAmount(debit) }];
    for (const [w, amt] of credits) if (amt > 0) entries.push({ account_id: w, side: "credit", amount: creemAmount(amt) });
    trackMirror(account);
    for (const a of providerAccounts) trackMirror(a);
    return {
      key: `ns_settle_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`,
      account,
      walletId,
      charges: take,
      entries,
      deltas,
      debit,
      providerMicros,
      platformMicros: debit - providerMicros,
      providers: providerAccounts.size,
      usage,
      attempts: 0,
      synced: false,
    };
  }

  async function sendBatch(b: Batch) {
    try {
      const tx = await client!.request("POST", "/v1/customer-credits/transactions", { reference: b.key, idempotency_key: b.key, entries: b.entries });
      stats.batches++;
      stats.settledJobs += b.charges.length;
      stats.settledMicros += b.debit;
      stats.settledCredits += num(toCredits(b.debit));
      stats.providerCredits += num(toCredits(b.providerMicros));
      stats.platformCredits += num(toCredits(b.platformMicros));
      stats.lastBatch = {
        transactionId: tx?.id ?? null,
        key: b.key,
        account: b.account,
        jobs: b.charges.length,
        entries: b.entries.length,
        minEntryCredits: Math.min(...b.entries.map((e) => num(readCredits(e.amount)))),
        debit: both(b.debit),
        provider: both(b.providerMicros),
        platform: both(b.platformMicros),
        providers: b.providers,
        at: Date.now(),
      };
      stats.lastError = null;
      usageQueue.push(...b.usage);
      batch = null;
    } catch (e) {
      b.attempts++;
      if (e instanceof CreemError && e.code === "insufficient_balance" && !b.synced) {
        await reconcile(b.account, "insufficient-balance", SPEND_BUCKET);
        b.synced = true;
        return;
      }
      if (e instanceof CreemError && e.status >= 400 && e.status < 500 && e.status !== 429 && b.attempts >= 3) {
        stats.droppedBatches++;
        batch = null;
        for (const a of b.deltas.keys()) if (a !== PLATFORM_ACCOUNT) reconcileQueue.add(a);
      }
      throw e;
    }
  }

  async function sendUsage() {
    while (usageQueue.length) {
      const chunk = usageQueue.slice(0, 100);
      try {
        await client!.request("POST", "/v1/events/ingest", { events: chunk });
        stats.usageEvents += chunk.length;
        usageQueue = usageQueue.slice(chunk.length);
      } catch (e) {
        if (e instanceof CreemError && e.status === 422) usageQueue = usageQueue.slice(chunk.length);
        throw e;
      }
    }
  }

  async function flush(force = false) {
    if (flushing || !client) return;
    flushing = true;
    try {
      await ensureReady();
      for (let i = 0; i < 20; i++) {
        if (!batch) batch = await buildBatch(force);
        if (!batch) break;
        await sendBatch(batch);
      }
      if (!batch && reconcileQueue.size) {
        for (const a of [...reconcileQueue]) {
          reconcileQueue.delete(a);
          try {
            await reconcile(a, "mirror");
          } catch (e) {
            log(`ledger-sync failed for ${a}:`, errMsg(e));
          }
        }
      }
      if (usageQueue.length) await sendUsage();
    } catch (e) {
      stats.lastError = errMsg(e);
      log("settlement error:", stats.lastError);
    } finally {
      flushing = false;
    }
  }

  async function flushNow(timeoutMs = 20_000) {
    const until = Date.now() + timeoutMs;
    while (flushing && Date.now() < until) await Bun.sleep(50);
    await flush(true);
  }

  function forbidden(message: string): Response {
    return json({ error: "forbidden", message }, 403);
  }

  function knownDeviceAccount(deviceId: string): string | null {
    const account = `device:${deviceId}`;
    return deps.ledger.entries(account).some((e) => e.type === "provider_earn") ? account : null;
  }

  function resolveProviderAccount(deviceId: string): string | null {
    const accounts = new Set(deps.ledger.entries().filter((e) => e.type === "provider_earn").map((e) => e.account));
    if (accounts.has(deviceId)) return deviceId;
    for (const a of accounts) if (a.endsWith(`:${deviceId}`) || a.endsWith(`/${deviceId}`)) return a;
    for (const a of accounts) if (a.includes(deviceId)) return a;
    return null;
  }

  async function readJson(req: Request): Promise<any> {
    return (await req.json().catch(() => ({}))) ?? {};
  }

  function verifyRedirect(url: URL): "valid" | "invalid" | "absent" {
    const sig = url.searchParams.get("signature");
    if (!sig || !key) return "absent";
    const parts: string[] = [];
    for (const [k, v] of url.searchParams) if (k !== "signature" && v) parts.push(`${k}=${v}`);
    parts.push(`salt=${key}`);
    return createHash("sha256").update(parts.join("|")).digest("hex") === sig ? "valid" : "invalid";
  }

  async function walletView(account: string) {
    const bucket = mirrorBucket(account);
    const [customerId, walletId] = await Promise.all([ensureCustomer(account), ensureWallet(account, bucket)]);
    const have = await walletBalance(walletId);
    const ledgerMicros = deps.ledger.balance(account);
    const unsettled = unsettledMicros(account);
    const expected = toCredits(Math.max(0, ledgerMicros - unsettled));
    return {
      account,
      bucket,
      customerId,
      walletId,
      creem: fromCreem(have),
      ledger: both(ledgerMicros),
      unsettled: both(unsettled),
      expectedCredits: num(expected),
      driftCredits: num(have - expected),
      inSync: have === expected,
    };
  }

  async function handleWallet(url: URL, local: boolean): Promise<Response> {
    const deviceId = url.searchParams.get("deviceId");
    let account: string;
    if (local) account = url.searchParams.get("account") || (deviceId ? resolveProviderAccount(deviceId) ?? `device:${deviceId}` : deps.requesterAccount);
    else {
      if (url.searchParams.get("account")) return forbidden("only the server's own machine can look up an arbitrary account; pass deviceId");
      const known = deviceId ? knownDeviceAccount(deviceId) : deps.requesterAccount;
      if (!known) return json({ error: "unknown_device", message: "No earnings recorded for this device yet." }, 404);
      account = known;
    }
    const rate = { unit: CREDIT_UNIT, creditsPerMicro: CREDITS_PER_MICRO, creditsPerUsd: CREDITS_PER_USD, rate: RATE_LABEL };
    if (!client) {
      const m = deps.ledger.balance(account);
      return json({ configured: false, source: "ledger", label: `${PRODUCT_NAME} ledger`, account, ...rate, credits: num(toCredits(Math.max(0, m))), micros: m });
    }
    try {
      await ensureReady();
      const v = await walletView(account);
      let redeemed: Record<string, unknown> | null = null;
      if (v.bucket === EARNINGS_BUCKET) {
        const sw = await ensureWallet(account, SPEND_BUCKET);
        redeemed = { bucket: SPEND_BUCKET, walletId: sw, ...fromCreem(await walletBalance(sw)) };
      }
      return json({
        configured: true,
        source: "creem",
        label: "Creem wallet",
        ...rate,
        account,
        credits: v.creem.credits,
        micros: v.creem.micros,
        bucket: v.bucket,
        walletId: v.walletId,
        customerId: v.customerId,
        ledger: v.ledger,
        unsettled: v.unsettled,
        driftCredits: v.driftCredits,
        inSync: v.inSync,
        redeemed,
      });
    } catch (e) {
      return json({ error: "creem_wallet_failed", message: errMsg(e), account }, 502);
    }
  }

  async function handleReturn(url: URL): Promise<Response> {
    const checkoutId = url.searchParams.get("checkout_id");
    const signature = verifyRedirect(url);
    const home = homeUrl(url);
    if (!checkoutId) return returnPage({ state: "error", title: "No checkout to confirm", detail: "This page is opened by Creem after a payment.", rows: [], signature, homeUrl: home });
    if (!client) return returnPage({ state: "error", title: "Billing is not configured", detail: "CREEM_API_KEY is missing on the server.", rows: [["Checkout", checkoutId]], signature, homeUrl: home });
    try {
      await ensureReady().catch(() => {});
      const chk = await client.request("GET", `/v1/checkouts?checkout_id=${encodeURIComponent(checkoutId)}`);
      const r = applyCheckout(chk, "return");
      if (chk.status !== "completed") {
        return returnPage({ state: "pending", title: "Confirming your payment", detail: `Creem reports this checkout as ${chk.status}. This page refreshes until it completes.`, rows: [["Checkout", checkoutId]], signature, refresh: true, homeUrl: home });
      }
      const account = String(r.account);
      const added = toCredits(Number(r.creditMicros ?? 0));
      const rows: [string, string][] = [["Added", `+${fmtCredits(added)}`]];
      try {
        const v = await walletView(account);
        const shown = BigInt(v.creem.credits);
        rows.push(["Creem wallet", fmtCredits(shown)]);
        rows.push(["Worth", fmtUsdFromMicros(creditsToMicros(shown))]);
        if (!v.inSync) rows.push(["Syncing", `${v.driftCredits < 0 ? "+" : "-"}${fmtCredits(Math.abs(v.driftCredits))}`]);
      } catch {}
      rows.push(["Rate", RATE_LABEL], ["Account", account], ["Checkout", checkoutId]);
      if (r.orderId) rows.push(["Order", String(r.orderId)]);
      const pack = findPack(r.packId);
      return returnPage({
        state: "paid",
        title: pack ? `${pack.name} pack: ${fmtCredits(packCredits(pack))} added` : `${fmtCredits(added)} added`,
        detail: r.duplicate ? "Already credited, nothing was added twice." : "Your credits are in your Creem wallet. Each verified job draws its price from them.",
        rows,
        signature,
        homeUrl: home,
      });
    } catch (e) {
      return returnPage({ state: "error", title: "Could not confirm the payment", detail: errMsg(e), rows: [["Checkout", checkoutId]], signature, homeUrl: home });
    }
  }

  async function handlePayout(req: Request, local: boolean): Promise<Response> {
    const body = await readJson(req);
    const deviceId = typeof body.deviceId === "string" ? body.deviceId : undefined;
    if (!local && typeof body.account === "string" && body.account) return forbidden("a payout from outside the server's machine names a deviceId, never an account");
    const account = local
      ? typeof body.account === "string" && body.account
        ? body.account
        : deviceId
          ? resolveProviderAccount(deviceId)
          : null
      : deviceId
        ? knownDeviceAccount(deviceId)
        : null;
    if (!account) return json({ error: "unknown_provider", message: "No earnings are recorded for this deviceId." }, 404);
    const owed = deps.ledger.balance(account);
    if (owed <= 0) return json({ error: "nothing_to_pay_out", account, balance: both(owed) }, 400);
    let amount = owed;
    let creem: Record<string, unknown> | null = null;
    if (client) {
      try {
        await ensureReady();
        await flushNow();
        const from = await ensureWallet(account, EARNINGS_BUCKET);
        const to = await ensureWallet(account, SPEND_BUCKET);
        amount = Math.min(owed, creditsToMicros(await walletBalance(from)));
        if (amount <= 0) return json({ error: "earnings_not_settled", message: "Earnings are still settling on Creem; retry in a few seconds.", account, ledger: both(owed) }, 409);
        const tx = await client.request("POST", "/v1/customer-credits/transactions", {
          reference: `payout:${deviceId ?? account}`.slice(0, 200),
          idempotency_key: `ns_payout_${randomUUID()}`,
          entries: [
            { account_id: from, side: "debit", amount: creemAmount(amount) },
            { account_id: to, side: "credit", amount: creemAmount(amount) },
          ],
        });
        creem = {
          transactionId: tx.id,
          customerId: await ensureCustomer(account),
          from: { bucket: EARNINGS_BUCKET, walletId: from, ...fromCreem(await walletBalance(from)) },
          to: { bucket: SPEND_BUCKET, walletId: to, ...fromCreem(await walletBalance(to)) },
        };
      } catch (e) {
        return json({ error: "creem_payout_failed", message: errMsg(e) }, 502);
      }
    }
    const ref = `payout:${(creem?.transactionId as string) ?? randomUUID()}`;
    deps.ledger.credit(account, -amount, "payout", ref, `Earnings redeemed to the owner's ${PRODUCT_NAME} credits wallet on Creem`);
    return json({
      ok: true,
      account,
      deviceId: deviceId ?? null,
      amountMicros: amount,
      credits: num(toCredits(amount)),
      method: "creem_credits",
      creem,
      ledger: both(deps.ledger.balance(account)),
      cashOut: "Creem has no API to send cash to arbitrary third parties. Cash reaches people through Creem Revenue Splits (POST /v1/splits) to a verified Creem store or invited email, paid on Creem's payout schedule.",
    });
  }

  async function handleStatus(url: URL): Promise<Response> {
    const account = url.searchParams.get("account") || deps.requesterAccount;
    if (client) await ensureReady().catch(() => {});
    const base = {
      configured: !!client,
      mode: client ? (client.testMode ? "test" : "custom") : "disabled",
      apiBase: client?.base ?? null,
      initError,
      unit: CREDIT_UNIT,
      creditsPerMicro: CREDITS_PER_MICRO,
      rate: RATE_LABEL,
      buckets: { spend: SPEND_BUCKET, earnings: EARNINGS_BUCKET, platform: PLATFORM_BUCKET },
      packs: PACKS.map((p) => ({ ...p, credits: num(packCredits(p)), productId: productIds.get(p.id) ?? null })),
      meters: Object.fromEntries(meterIds),
      relay: relay ? { id: relay.id, lastPollAt: stats.relayLastPollAt, delivered: stats.relayDelivered, lastError: stats.relayLastError } : null,
      webhook: httpHook ? { id: httpHook.id, url: httpHook.url } : null,
      settlement: { queued: queue.length, inflight: batch ? batch.charges.length : 0, pendingUsageEvents: usageQueue.length, pendingSyncs: reconcileQueue.size, ...stats },
      recentEvents,
    };
    if (!client) return json({ ...base, account: { name: account, ledger: both(deps.ledger.balance(account)) } });
    try {
      await ensureReady();
      const view = await walletView(account);
      const platformWallet = await ensureWallet(PLATFORM_ACCOUNT, PLATFORM_BUCKET);
      const spendMeter = meterIds.get(SPEND_METER);
      const jobsMeter = meterIds.get(JOBS_METER);
      const [platBal, spent, jobs] = await Promise.all([
        walletBalance(platformWallet),
        spendMeter ? client.request("GET", `/v1/meters/${spendMeter}/consumed?customer_id=${view.customerId}`).catch(() => null) : null,
        jobsMeter ? client.request("GET", `/v1/meters/${jobsMeter}/consumed?customer_id=${view.customerId}`).catch(() => null) : null,
      ]);
      const provider = url.searchParams.get("provider");
      let providerView: Record<string, unknown> | null = null;
      if (provider) {
        const pv = await walletView(provider);
        const sw = await ensureWallet(provider, SPEND_BUCKET);
        providerView = { ...pv, redeemed: { bucket: SPEND_BUCKET, walletId: sw, ...fromCreem(await walletBalance(sw)) } };
      }
      return json({
        ...base,
        account: {
          ...view,
          meteredCredits: spent ? Number(spent.units) : null,
          meteredJobs: jobs ? Number(jobs.units) : null,
          period: spent ? { start: spent.period_start, end: spent.period_end } : null,
        },
        platform: { walletId: platformWallet, bucket: PLATFORM_BUCKET, ...fromCreem(platBal) },
        provider: providerView,
      });
    } catch (e) {
      return json({ ...base, error: errMsg(e) }, 502);
    }
  }

  async function handleCheckout(req: Request, url: URL, local: boolean): Promise<Response> {
    if (!client) return notConfigured();
    const body = await readJson(req);
    const pack = findPack(body.packId);
    if (!pack) return json({ error: "unknown_pack", packs: PACKS.map((p) => p.id) }, 400);
    const asked = typeof body.account === "string" && body.account ? body.account : deps.requesterAccount;
    if (!local && asked !== deps.requesterAccount) return forbidden("checkouts from outside the server's machine top up the requester wallet only");
    const account = asked;
    try {
      await ensureReady();
      const productId = productIds.get(pack.id);
      if (!productId) return json({ error: "product_missing", packId: pack.id }, 502);
      let customer: Record<string, string>;
      if (typeof body.email === "string" && body.email.includes("@")) customer = { email: body.email };
      else {
        customer = { id: await ensureCustomer(account) };
        await ensureWallet(account, SPEND_BUCKET);
      }
      const chk = await client.request("POST", "/v1/checkouts", {
        product_id: productId,
        request_id: `ns_${pack.id}_${randomUUID().slice(0, 12)}`,
        success_url: `${homeUrl(url).replace(/\/$/, "")}/api/billing/return`,
        customer,
        metadata: { account, packId: pack.id, creditMicros: String(pack.creditMicros), credits: packCredits(pack).toString(), source: "nightshift" },
      });
      return json({ url: chk.checkout_url, checkoutId: chk.id, packId: pack.id, credits: num(packCredits(pack)), account, testMode: client.testMode });
    } catch (e) {
      return json({ error: "creem_checkout_failed", message: errMsg(e) }, 502);
    }
  }

  async function handleWebhook(req: Request): Promise<Response> {
    const raw = await req.text();
    if (client) await ensureReady().catch(() => {});
    const secrets = knownSecrets();
    if (!secrets.length) return json({ error: "webhook_secret_missing", message: "Set CREEM_WEBHOOK_SECRET or CREEM_API_KEY so the server can register its own endpoint." }, 503);
    if (!verifySignature(raw, req.headers.get("creem-signature"), secrets)) return json({ error: "invalid_signature" }, 401);
    let evt: any;
    try {
      evt = JSON.parse(raw);
    } catch {
      return json({ error: "invalid_json" }, 400);
    }
    try {
      return json({ ok: true, ...(await processEvent(evt, "webhook")) });
    } catch (e) {
      return json({ error: "processing_failed", message: errMsg(e) }, 500);
    }
  }

  async function handleDevTopup(req: Request): Promise<Response> {
    const body = await readJson(req);
    const micros = Math.round(Number(body.micros ?? 5_000_000));
    if (!Number.isFinite(micros) || micros <= 0) return json({ error: "invalid_amount" }, 400);
    const account = typeof body.account === "string" && body.account ? body.account : deps.requesterAccount;
    const ref = `dev:${randomUUID().slice(0, 12)}`;
    deps.ledger.credit(account, micros, "topup", ref, "dev top-up");
    deps.onTopup(micros);
    if (client) {
      mirrored.add(account);
      reconcileQueue.add(account);
      startTimers();
    }
    return json({ ok: true, balanceMicros: deps.ledger.balance(account), credits: num(toCredits(micros)), creemSync: client ? "scheduled" : "off" });
  }

  if (client) {
    setTimeout(() => void ensureReady().catch(() => {}), 0);
  } else {
    log("CREEM_API_KEY not set: checkout disabled, dev-topup only");
  }

  return {
    async handle(req, url, ctx) {
      const p = url.pathname;
      if (!p.startsWith("/api/billing")) return null;
      const m = req.method;
      const local = ctx?.local === true;
      if (m === "POST" && p === "/api/billing/dev-topup") {
        if (!local || process.env.ALLOW_DEV_TOPUP !== "1") return forbidden("dev-topup only works from the server's own machine with ALLOW_DEV_TOPUP=1");
        return handleDevTopup(req);
      }
      if (m === "GET" && p === "/api/billing/packs") {
        return json({
          packs: PACKS.map(({ id, name, priceCents, creditMicros }) => ({ id, name, priceCents, creditMicros, credits: num(toCredits(creditMicros)) })),
          unit: CREDIT_UNIT,
          creditsPerUsd: CREDITS_PER_USD,
          rate: RATE_LABEL,
          checkout: !!client,
          testMode: client?.testMode ?? null,
        });
      }
      if (m === "GET" && p === "/api/billing/wallet") return handleWallet(url, local);
      if (m === "POST" && p === "/api/billing/checkout") return handleCheckout(req, url, local);
      if (m === "POST" && p === "/api/billing/webhook") return handleWebhook(req);
      if (m === "GET" && p === "/api/billing/return") return handleReturn(url);
      if (m === "POST" && p === "/api/billing/payout") return handlePayout(req, local);
      if (m === "GET" && p === "/api/billing/status") {
        if (!local) return forbidden("billing status is only available from the server's own machine");
        return handleStatus(url);
      }
      if (m === "POST" && p === "/api/billing/sync") {
        if (!local) return forbidden("billing sync is only available from the server's own machine");
        if (!client) return notConfigured();
        reconcileQueue.add(deps.requesterAccount);
        await flushNow();
        await pollRelay();
        return json({ ok: true, queued: queue.length, inflight: batch ? batch.charges.length : 0, lastBatch: stats.lastBatch, lastSync: stats.lastSync, lastError: stats.lastError });
      }
      return json({ error: "not_found", path: p }, 404);
    },
    onCharge(account, amountMicros, ref) {
      try {
        if (!client) return;
        const amount = Math.round(Number(amountMicros));
        if (!account || !Number.isSafeInteger(amount) || amount <= 0) return;
        queue.push({ account, amount, ref: String(ref ?? ""), t: Date.now() });
        stats.queuedTotal++;
        startTimers();
      } catch {}
    },
  };
}
