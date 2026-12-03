import { openStore } from "./db";

const scenario = process.argv[2] ?? "normal";
const wallets = new Map<string, { id: string; customer: string; name: string; balance: bigint }>();
const applied = new Map<string, number>();
const seenKeys: string[] = [];
let txRequests = 0;
let txInFlight = 0;
let txMaxInFlight = 0;
let txApplied = 0;
let failuresLeft = scenario === "error-after-apply" ? 2 : 0;
let seq = 0;
const rejections: string[] = [];
process.on("unhandledRejection", (e) => rejections.push(String(e)));
process.on("uncaughtException", (e) => rejections.push(`uncaught ${String(e)}`));

function reply(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

const fake = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const url = new URL(req.url);
    const p = url.pathname;
    const m = req.method;
    const body: any = m === "GET" ? null : await req.json().catch(() => ({}));
    if (p === "/v1/products/search") return reply({ items: [] });
    if (p === "/v1/products") return reply({ id: `prod_${++seq}`, features: [{ type: "customerCredits", customer_credits: { amount: body.features[0].customer_credits.amount } }] });
    if (p === "/v1/meters") return m === "GET" ? reply({ items: [] }) : reply({ id: `meter_${++seq}` });
    if (p === "/v1/webhooks") return reply({ items: [] });
    if (p === "/v1/customers") return reply({ id: `cust_${body.email}` });
    if (p === "/v1/events/ingest") return reply({ ok: true });
    if (p === "/v1/customer-credits/accounts" && m === "GET") {
      const c = url.searchParams.get("customer_id");
      return reply({ data: [...wallets.values()].filter((w) => w.customer === c).map((w) => ({ id: w.id, name: w.name })) });
    }
    if (p === "/v1/customer-credits/accounts" && m === "POST") {
      const id = `acct_${++seq}`;
      wallets.set(id, { id, customer: body.customer_id, name: body.name, balance: 0n });
      return reply({ id });
    }
    const bal = p.match(/^\/v1\/customer-credits\/accounts\/([^/]+)\/(balance|credit|debit)$/);
    if (bal) {
      const w = wallets.get(bal[1]!)!;
      if (bal[2] === "credit") w.balance += BigInt(body.amount);
      if (bal[2] === "debit") w.balance -= BigInt(body.amount);
      return reply(bal[2] === "balance" ? { balance: w.balance.toString() } : { id: `tx_${++seq}` });
    }
    if (p === "/v1/customer-credits/transactions") {
      txRequests++;
      txInFlight++;
      txMaxInFlight = Math.max(txMaxInFlight, txInFlight);
      seenKeys.push(body.idempotency_key);
      try {
        if (scenario === "slow") await Bun.sleep(1500);
        if (applied.has(body.idempotency_key)) return scenario === "empty-body" ? new Response("", { status: 200 }) : reply({ id: `tx_replay_${applied.get(body.idempotency_key)}` });
        for (const e of body.entries) {
          const w = wallets.get(e.account_id)!;
          if (e.side === "debit" && w.balance < BigInt(e.amount)) return reply({ error: { code: "insufficient_balance", message: "not enough credits" } }, 400);
        }
        for (const e of body.entries) {
          const w = wallets.get(e.account_id)!;
          w.balance += e.side === "credit" ? BigInt(e.amount) : -BigInt(e.amount);
        }
        txApplied++;
        applied.set(body.idempotency_key, ++seq);
        if (failuresLeft > 0) {
          failuresLeft--;
          return reply({ error: "internal" }, 500);
        }
        if (scenario === "empty-body") return new Response("", { status: 200 });
        return reply({ id: `tx_${seq}` });
      } finally {
        txInFlight--;
      }
    }
    return reply({ error: "not_found", path: p }, 404);
  },
});

process.env.CREEM_API_KEY = "fake_key_for_fault_injection";
process.env.CREEM_API_BASE = `http://127.0.0.1:${fake.port}`;
process.env.CREEM_WEBHOOK_RELAY = "0";
process.env.CREEM_SETTLE_MS = "200";

const { creemBase } = await import("./creem/client");
if (!creemBase().startsWith("http://127.0.0.1:")) throw new Error("refusing to run against a real Creem base");
const { createBilling } = await import("./creem/index");

const store = openStore(":memory:");
const requester = "requester:demo";
const startMicros = scenario === "wallet-short" ? 500 : 1_000_000;
store.ledger.credit(requester, startMicros, "topup", "seed", "seed");
const billing = createBilling({ ledger: store.ledger, publicUrl: "http://localhost:1", requesterAccount: requester, onTopup() {} });

await Bun.sleep(600);

function charge(jobId: string, price: number, device: string) {
  const provider = Math.floor((price * 80) / 100);
  store.ledger.credit(requester, -price, "job_charge", jobId, "job");
  store.ledger.credit("nightshift:platform", price - provider, "platform_fee", jobId, "job");
  store.ledger.credit(`device:${device}`, provider, "provider_earn", jobId, "job");
  billing.onCharge(requester, price, jobId);
}

const t0 = Date.now();
for (let i = 0; i < 5; i++) charge(`j${i}`, 200, i % 2 ? "mac" : "phone");
if (scenario === "slow") {
  await Bun.sleep(400);
  for (let i = 5; i < 10; i++) charge(`j${i}`, 200, "mac");
}
const onChargeMs = Date.now() - t0;
await Bun.sleep(scenario === "slow" ? 5000 : scenario === "error-after-apply" ? 4500 : 2500);

const status: any = await (await billing.handle(new Request("http://localhost/api/billing/status"), new URL("http://localhost/api/billing/status"), { local: true }))!.json();
const s = status.settlement;
const byName = (n: string) => [...wallets.values()].filter((w) => w.name.startsWith(n)).map((w) => `${w.customer}=${w.balance}`);
console.log(
  JSON.stringify(
    {
      scenario,
      onChargeMs,
      ledger: { requester: store.ledger.balance(requester), mac: store.ledger.balance("device:mac"), phone: store.ledger.balance("device:phone"), platform: store.ledger.balance("nightshift:platform") },
      fakeCreemWallets: { spend: byName("credits"), earned: byName("earned_credits"), platform: byName("platform_fee") },
      txRequests,
      txApplied,
      distinctKeys: new Set(seenKeys).size,
      txMaxInFlight,
      stats: { queued: s.queued, inflight: s.inflight, batches: s.batches, settledJobs: s.settledJobs, settledMicros: s.settledMicros, droppedBatches: s.droppedBatches, syncs: s.syncs, lastError: s.lastError },
      accountInSync: status.account?.inSync,
      accountDrift: status.account?.driftCredits,
      rejections,
    },
    null,
    1,
  ),
);
fake.stop(true);
process.exit(0);
