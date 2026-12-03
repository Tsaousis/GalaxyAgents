import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Capabilities, LedgerApi, LedgerEntry, Micros, TaskView } from "../shared/protocol";

export interface DeviceRecord {
  id: string;
  owner: string;
  caps: Capabilities;
  earnedMicros: Micros;
  jobsAccepted: number;
  jobsRejected: number;
  reputation: number;
  joinedAt: number;
}

export interface Store {
  ledger: LedgerApi;
  ledgerRecent(limit: number): LedgerEntry[];
  ledgerTotals(): { providerMicros: Micros; platformMicros: Micros };
  ledgerCount(account: string): number;
  loadDevice(id: string): DeviceRecord | null;
  saveDevice(d: DeviceRecord): void;
  saveTask(task: TaskView): void;
  recentTasks(limit: number): TaskView[];
  loadTask(id: string): TaskView | null;
  saveJobResult(jobId: string, resultJson: string): void;
  loadJobResult(jobId: string): string | null;
  close(): void;
}

let ledgerSeq = 0;

function newEntryId(): string {
  ledgerSeq = (ledgerSeq + 1) % 1_000_000;
  return `le_${Date.now().toString(36)}${ledgerSeq.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

interface LedgerRow {
  id: string;
  t: number;
  type: LedgerEntry["type"];
  account: string;
  amount: number;
  ref: string;
  memo: string | null;
}

function rowToEntry(r: LedgerRow): LedgerEntry {
  const e: LedgerEntry = { id: r.id, t: r.t, type: r.type, account: r.account, amountMicros: r.amount, ref: r.ref };
  if (r.memo != null) e.memo = r.memo;
  return e;
}

export function openStore(path: string): Store {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true });
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA synchronous = NORMAL;");
  db.exec(`CREATE TABLE IF NOT EXISTS ledger (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    t INTEGER NOT NULL,
    type TEXT NOT NULL,
    account TEXT NOT NULL,
    amount INTEGER NOT NULL,
    ref TEXT NOT NULL,
    memo TEXT
  )`);
  db.exec("CREATE INDEX IF NOT EXISTS ledger_account ON ledger(account)");
  db.exec(`CREATE TABLE IF NOT EXISTS devices (
    id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    caps TEXT NOT NULL,
    earned INTEGER NOT NULL,
    accepted INTEGER NOT NULL,
    rejected INTEGER NOT NULL,
    reputation REAL NOT NULL,
    joined_at INTEGER NOT NULL
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    json TEXT NOT NULL
  )`);

  db.exec(`CREATE TABLE IF NOT EXISTS job_results (
    job_id TEXT PRIMARY KEY,
    t INTEGER NOT NULL,
    json TEXT NOT NULL
  )`);
  const resultUpsert = db.prepare(
    "INSERT INTO job_results (job_id, t, json) VALUES (?, ?, ?) ON CONFLICT(job_id) DO UPDATE SET json = excluded.json, t = excluded.t",
  );
  const resultGet = db.prepare("SELECT json FROM job_results WHERE job_id = ?");

  const insertEntry = db.prepare(
    "INSERT INTO ledger (id, t, type, account, amount, ref, memo) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  const balanceQuery = db.prepare("SELECT COALESCE(SUM(amount), 0) AS b FROM ledger WHERE account = ?");
  const countQuery = db.prepare("SELECT COUNT(*) AS c FROM ledger WHERE account = ?");
  const entriesFor = db.prepare("SELECT * FROM ledger WHERE account = ? ORDER BY seq DESC");
  const entriesAll = db.prepare("SELECT * FROM ledger ORDER BY seq DESC");
  const entriesRecent = db.prepare("SELECT * FROM ledger ORDER BY seq DESC LIMIT ?");
  const totalsQuery = db.prepare(
    "SELECT type, COALESCE(SUM(amount), 0) AS s FROM ledger WHERE type IN ('provider_earn', 'platform_fee') GROUP BY type",
  );
  const deviceGet = db.prepare("SELECT * FROM devices WHERE id = ?");
  const deviceUpsert = db.prepare(`INSERT INTO devices (id, owner, caps, earned, accepted, rejected, reputation, joined_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET owner = excluded.owner, caps = excluded.caps, earned = excluded.earned,
      accepted = excluded.accepted, rejected = excluded.rejected, reputation = excluded.reputation`);
  const taskUpsert = db.prepare(
    "INSERT INTO tasks (id, created_at, json) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json",
  );
  const tasksRecent = db.prepare("SELECT json FROM tasks ORDER BY created_at DESC LIMIT ?");
  const taskById = db.prepare("SELECT json FROM tasks WHERE id = ?");

  const ledger: LedgerApi = {
    credit(account, amountMicros, type, ref, memo) {
      if (!Number.isSafeInteger(amountMicros)) throw new Error(`ledger amount must be an integer, got ${amountMicros}`);
      insertEntry.run(newEntryId(), Date.now(), type, account, amountMicros, ref, memo ?? null);
    },
    balance(account) {
      return (balanceQuery.get(account) as { b: number }).b;
    },
    entries(account) {
      const rows = (account ? entriesFor.all(account) : entriesAll.all()) as LedgerRow[];
      return rows.map(rowToEntry);
    },
  };

  return {
    ledger,
    ledgerRecent(limit) {
      return (entriesRecent.all(limit) as LedgerRow[]).map(rowToEntry);
    },
    ledgerTotals() {
      const rows = totalsQuery.all() as { type: string; s: number }[];
      let providerMicros = 0;
      let platformMicros = 0;
      for (const r of rows) {
        if (r.type === "provider_earn") providerMicros = r.s;
        if (r.type === "platform_fee") platformMicros = r.s;
      }
      return { providerMicros, platformMicros };
    },
    ledgerCount(account) {
      return (countQuery.get(account) as { c: number }).c;
    },
    loadDevice(id) {
      const r = deviceGet.get(id) as
        | { id: string; owner: string; caps: string; earned: number; accepted: number; rejected: number; reputation: number; joined_at: number }
        | null;
      if (!r) return null;
      return {
        id: r.id,
        owner: r.owner,
        caps: JSON.parse(r.caps),
        earnedMicros: r.earned,
        jobsAccepted: r.accepted,
        jobsRejected: r.rejected,
        reputation: r.reputation,
        joinedAt: r.joined_at,
      };
    },
    saveDevice(d) {
      deviceUpsert.run(d.id, d.owner, JSON.stringify(d.caps), d.earnedMicros, d.jobsAccepted, d.jobsRejected, d.reputation, d.joinedAt);
    },
    saveTask(task) {
      taskUpsert.run(task.id, task.createdAt, JSON.stringify(task));
    },
    recentTasks(limit) {
      return (tasksRecent.all(limit) as { json: string }[]).map((r) => JSON.parse(r.json) as TaskView);
    },
    loadTask(id) {
      const row = taskById.get(id) as { json: string } | null;
      return row ? (JSON.parse(row.json) as TaskView) : null;
    },
    saveJobResult(jobId, resultJson) {
      resultUpsert.run(jobId, Date.now(), resultJson);
    },
    loadJobResult(jobId) {
      const r = resultGet.get(jobId) as { json: string } | null;
      return r ? r.json : null;
    },
    close() {
      db.close();
    },
  };
}
