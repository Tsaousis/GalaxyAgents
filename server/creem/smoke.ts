import { randomUUID } from "node:crypto";
import { CREDITS_PER_MICRO, type LedgerApi, type LedgerEntry } from "../../shared/protocol";

process.env.CREEM_RELAY_NAME ||= "nightshift-smoke-relay";
process.env.CREEM_SETTLE_MS ||= "500";
process.env.CREEM_RELAY_MS ||= "1000";
const smokeSecret = `whsec_smoke_${randomUUID().replace(/-/g, "")}`;
process.env.CREEM_WEBHOOK_SECRET = smokeSecret;

const { createBilling, signWebhook } = await import("./index");

const entries: LedgerEntry[] = [];
const ledger: LedgerApi = {
  credit(account, amountMicros, type, ref, memo) {
    entries.push({ id: randomUUID(), t: Date.now(), type, account, amountMicros, ref, memo });
  },
  balance(account) {
    return entries.filter((e) => e.account === account).reduce((s, e) => s + e.amountMicros, 0);
  },
  entries(account) {
    return account ? entries.filter((e) => e.account === account) : entries.slice();
  },
};

const requester = process.env.SMOKE_ACCOUNT || "smoke:requester";
let topups = 0;
const billing = createBilling({
  ledger,
  publicUrl: process.env.PUBLIC_URL || "http://localhost:8787",
  requesterAccount: requester,
  onTopup(m) {
    topups += m;
  },
});

const base = "http://localhost:8787";
async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const url = new URL(base + path);
  const req = new Request(url, {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  const res = await billing.handle(req, url);
  if (!res) throw new Error(`no route ${method} ${path}`);
  const text = await res.text();
  let data: any = text;
  try {
    data = JSON.parse(text);
  } catch {}
  return { status: res.status, data, text };
}

let failures = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail === undefined ? "" : "  " + (typeof detail === "string" ? detail : JSON.stringify(detail))}`);
}

const usd = (m: number) => `$${(m / 1_000_000).toFixed(4)}`;
const fmt = (c: number) => `${c.toLocaleString("en-US")} credits`;

console.log(`\n== Nightshift x Creem smoke (${process.env.CREEM_API_KEY ? "test mode" : "no key"}) ==\n`);

const packs = await call("GET", "/api/billing/packs");
check("GET /packs keeps priceCents/creditMicros and adds credits", packs.status === 200 && packs.data.packs.length === 3 && packs.data.packs.every((p: any) => p.credits === p.creditMicros * CREDITS_PER_MICRO) && packs.data.packs[0].credits === 5_000_000 * CREDITS_PER_MICRO, packs.data.packs.map((p: any) => `${p.id}:${p.priceCents}c=${p.credits.toLocaleString("en-US")} credits`).join(" "));

const dev = await call("POST", "/api/billing/dev-topup", { micros: 2_000_000 });
check("POST /dev-topup", dev.status === 200 && dev.data.balanceMicros === 2_000_000 && dev.data.credits === 2_000_000 * CREDITS_PER_MICRO, dev.data);

if (!process.env.CREEM_API_KEY) {
  const co = await call("POST", "/api/billing/checkout", { packId: "starter" });
  check("checkout without key degrades to 503 JSON", co.status === 503 && co.data.error === "creem_not_configured", co.data.error);
  const w = await call("GET", "/api/billing/wallet");
  check("wallet without key falls back to the ledger, in credits", w.status === 200 && w.data.source === "ledger" && w.data.credits === 2_000_000 * CREDITS_PER_MICRO, w.data);
  console.log(`\n${failures ? `${failures} FAILED` : "ALL PASSED"}`);
  process.exit(failures ? 1 : 0);
}

const co = await call("POST", "/api/billing/checkout", { packId: "starter" });
check("POST /checkout creates a Creem test checkout", co.status === 200 && typeof co.data.url === "string" && co.data.url.includes("creem.io") && co.data.credits === 5_000_000 * CREDITS_PER_MICRO, co.data);
const checkoutId: string = co.data.checkoutId;

const ret = await call("GET", `/api/billing/return?checkout_id=${checkoutId}`);
check("GET /return reconciles via Creem API (unpaid -> pending page)", ret.status === 200 && ret.text.includes("Confirming your payment"));

const evt = {
  id: `evt_smoke_${randomUUID().slice(0, 8)}`,
  eventType: "checkout.completed",
  created_at: Date.now(),
  object: {
    id: checkoutId,
    object: "checkout",
    status: "completed",
    product: "prod_smoke",
    order: { id: `ord_smoke_${randomUUID().slice(0, 6)}`, amount: 500, status: "paid" },
    metadata: { account: requester, packId: "starter" },
  },
};
const raw = JSON.stringify(evt);
const bad = await call("POST", "/api/billing/webhook", raw, { "creem-signature": "0".repeat(64) });
check("webhook with bad signature rejected", bad.status === 401, bad.data);
const before = ledger.balance(requester);
const w1 = await call("POST", "/api/billing/webhook", raw, { "creem-signature": signWebhook(raw, smokeSecret) });
check("signed checkout.completed credits the ledger", w1.status === 200 && w1.data.applied === true && ledger.balance(requester) - before === 5_000_000 && w1.data.credits === 5_000_000 * CREDITS_PER_MICRO, w1.data);
const w2 = await call("POST", "/api/billing/webhook", raw, { "creem-signature": signWebhook(raw, smokeSecret) });
check("replayed webhook is a no-op (exactly once)", w2.status === 200 && w2.data.applied === false && ledger.balance(requester) - before === 5_000_000, { applied: w2.data.applied, duplicate: w2.data.duplicate });
check("onTopup fired for dev + checkout", topups === 7_000_000, topups);

const sync0 = await call("POST", "/api/billing/sync");
check("ledger-sync brings the Creem wallet to the ledger balance", sync0.status === 200, sync0.data.lastSync);
const w0 = await call("GET", "/api/billing/wallet");
check("GET /wallet: Creem wallet balance equals the ledger, in credits", w0.status === 200 && w0.data.label === "Creem wallet" && w0.data.inSync === true && w0.data.credits === ledger.balance(requester) * CREDITS_PER_MICRO, { credits: w0.data.credits, ledgerCredits: w0.data.ledger?.credits, bucket: w0.data.bucket, walletId: w0.data.walletId });

const s0 = await call("GET", `/api/billing/status`);
const creemStart: number = s0.data.account?.creem?.credits ?? NaN;
const platStart: number = s0.data.platform?.credits ?? NaN;
const syncStart: number = s0.data.settlement?.syncAdjustmentsCredits ?? 0;
console.log(`      Creem wallet ${s0.data.account?.walletId}: ${fmt(creemStart)}  platform fees: ${fmt(platStart)}`);

const runId = randomUUID().slice(0, 6);
const devices = [`dev-${runId}-mac`, `dev-${runId}-iphone`];
const providerOf = (d: string) => `device:${d}`;
let total = 0;
let providerTotal = 0;
let jobs = 0;
const JOBS = Number(process.env.SMOKE_JOBS ?? 40);
function job(price: number, winners: string[]) {
  const ref = `job_${runId}_${jobs++}`;
  const pool = Math.floor(price * 0.8);
  const per = winners.length ? Math.floor(pool / winners.length) : 0;
  ledger.credit(requester, -price, "job_charge", ref);
  billing.onCharge(requester, price, ref);
  const platform = price - per * winners.length;
  if (platform > 0) ledger.credit("platform", platform, "platform_fee", ref);
  for (const w of winners) if (per > 0) ledger.credit(providerOf(w), per, "provider_earn", ref);
  total += price;
  providerTotal += per * winners.length;
}
for (let i = 0; i < JOBS; i++) job(1000 + ((i * 37) % 9) * 250, [devices[i % 2]!]);
job(1, [devices[0]!]);
job(1, [devices[1]!]);
job(1, []);
job(2, [devices[0]!]);
job(7, [devices[0]!, devices[1]!]);
job(3001, [devices[0]!, devices[1]!]);
console.log(`      queued ${jobs} job charges (incl. 1, 1, 1, 2 and 7 micro jobs): ${fmt(total * CREDITS_PER_MICRO)} total, ${fmt(providerTotal * CREDITS_PER_MICRO)} to providers`);
const t0 = performance.now();
const sync = await call("POST", "/api/billing/sync");
const lb = sync.data.lastBatch ?? {};
check("settlement batch posted as one balanced Creem transaction", sync.status === 200 && !!lb.transactionId && sync.data.queued === 0 && lb.jobs === jobs, lb);
check("batch balances in credits and has no zero entries", lb.debit?.credits === lb.provider?.credits + lb.platform?.credits && lb.debit?.credits === total * CREDITS_PER_MICRO && lb.minEntryCredits >= CREDITS_PER_MICRO, { debit: lb.debit, provider: lb.provider, platform: lb.platform, minEntryCredits: lb.minEntryCredits });
console.log(`      settled in ${Math.round(performance.now() - t0)} ms`);

await Bun.sleep(2500);
const s1 = await call("GET", `/api/billing/status?provider=${encodeURIComponent(providerOf(devices[0]!))}`);
const creemAfter: number = s1.data.account?.credits ?? s1.data.account?.creem?.credits ?? NaN;
const syncDelta: number = (s1.data.settlement?.syncAdjustmentsCredits ?? 0) - syncStart;
check("Creem requester wallet debited by exactly the job total in credits", creemStart + syncDelta - creemAfter === total * CREDITS_PER_MICRO, { before: creemStart, after: creemAfter, syncDelta, totalCredits: total * CREDITS_PER_MICRO });
check("requester Creem wallet equals ledger in credits after settling", s1.data.account?.inSync === true && s1.data.account?.creem?.credits === ledger.balance(requester) * CREDITS_PER_MICRO, { creem: s1.data.account?.creem, ledger: s1.data.account?.ledger, drift: s1.data.account?.driftCredits });
check("platform fee wallet credited the remainder in credits", (s1.data.platform?.credits ?? NaN) - platStart === (total - providerTotal) * CREDITS_PER_MICRO, { gained: (s1.data.platform?.credits ?? NaN) - platStart, expected: (total - providerTotal) * CREDITS_PER_MICRO });
check("provider earnings wallet on Creem equals the ledger, in credits", s1.data.provider?.inSync === true && s1.data.provider?.creem?.credits === ledger.balance(providerOf(devices[0]!)) * CREDITS_PER_MICRO, { creem: s1.data.provider?.creem, ledger: s1.data.provider?.ledger, bucket: s1.data.provider?.bucket });
check("usage events ingested into Creem meters", (s1.data.settlement?.usageEvents ?? 0) >= jobs, { usageEvents: s1.data.settlement?.usageEvents, meteredCredits: s1.data.account?.meteredCredits, meteredJobs: s1.data.account?.meteredJobs });

const owed = ledger.balance(providerOf(devices[0]!));
const pay = await call("POST", "/api/billing/payout", { deviceId: devices[0] });
check("payout moves earned credits to the owner's spendable Creem wallet", pay.status === 200 && pay.data.amountMicros === owed && pay.data.credits === owed * CREDITS_PER_MICRO && ledger.balance(providerOf(devices[0]!)) === 0, { credits: pay.data.credits, micros: pay.data.amountMicros, creem: pay.data.creem });
const payAgain = await call("POST", "/api/billing/payout", { deviceId: devices[0] });
check("second payout has nothing to pay", payAgain.status === 400, payAgain.data.error);
const dw = await call("GET", `/api/billing/wallet?deviceId=${devices[0]}`);
check("GET /wallet?deviceId: earnings 0 credits, redeemed credits shown", dw.status === 200 && dw.data.credits === 0 && dw.data.redeemed?.credits === owed * CREDITS_PER_MICRO && dw.data.inSync === true, { credits: dw.data.credits, bucket: dw.data.bucket, redeemed: dw.data.redeemed });

job(1, []);
const tiny = await call("POST", "/api/billing/sync");
const tb = tiny.data.lastBatch ?? {};
check("lone 1-micro job with no provider share settles as a 2-entry balanced transaction", tb.jobs === 1 && tb.entries === 2 && tb.debit?.credits === CREDITS_PER_MICRO && tb.platform?.credits === CREDITS_PER_MICRO && tb.provider?.credits === 0, { entries: tb.entries, debit: tb.debit, provider: tb.provider, platform: tb.platform, tx: tb.transactionId });
const wEnd = await call("GET", "/api/billing/wallet");
check("requester Creem wallet still equals the ledger", wEnd.data.inSync === true && wEnd.data.credits === ledger.balance(requester) * CREDITS_PER_MICRO, { credits: wEnd.data.credits, ledger: wEnd.data.ledger, rate: wEnd.data.rate });

console.log(`\n      ledger: ${entries.length} entries, requester ${fmt(ledger.balance(requester) * CREDITS_PER_MICRO)} (${usd(ledger.balance(requester))})`);
console.log(`      ledger-syncs: ${s1.data.settlement?.syncs}, last ${JSON.stringify(s1.data.settlement?.lastSync)}`);
console.log(`      relay: ${JSON.stringify(s1.data.relay)}`);
console.log(`      checkout to pay by hand (card 4242 4242 4242 4242): ${co.data.url}`);

if (process.env.SMOKE_WAIT_PAYMENT) {
  const waitMs = Number(process.env.SMOKE_WAIT_PAYMENT) * 1000;
  console.log(`\n      waiting up to ${waitMs / 1000}s for a real checkout.completed via the webhook relay...`);
  const co2 = await call("POST", "/api/billing/checkout", { packId: "starter" });
  console.log(`      PAY_URL ${co2.data.url}`);
  const ref = `creem:${co2.data.checkoutId}`;
  const until = Date.now() + waitMs;
  while (Date.now() < until && !entries.some((e) => e.ref === ref)) await Bun.sleep(1000);
  const got = entries.find((e) => e.ref === ref);
  check("real Creem payment credited through the relay", !!got, got ?? "timed out");
  await Bun.sleep(3000);
  const w3 = await call("GET", "/api/billing/wallet");
  console.log(`      Creem wallet now ${fmt(w3.data.credits)}, inSync=${w3.data.inSync}, drift=${w3.data.driftCredits}`);
  const r2 = await call("GET", `/api/billing/return?checkout_id=${co2.data.checkoutId}`);
  check("return page shows paid state in credits", r2.text.includes("credits added"));
}

console.log(`\n${failures ? `${failures} FAILED` : "ALL PASSED"}`);
process.exit(failures ? 1 : 0);
