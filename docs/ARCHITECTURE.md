# Architecture

The types are in `shared/protocol.ts`, and `apple/NightshiftKit/Sources/NightshiftCore/Models.swift` mirrors them in Swift. Amounts are integers everywhere. A `Micros` value is one millionth of a dollar, and one credit equals one micro (`CREDITS_PER_MICRO = 1`). The ledger, the protocol and the Creem wallets all hold the same number.

## Components

| Component | Code | Role |
|---|---|---|
| Coordinator | `server/coordinator.ts`, `server/index.ts` | Bun HTTP and WebSocket server. It holds devices, tasks, jobs, leases, the SQLite ledger and the Keenable proxy. |
| Orchestrator | `server/orchestrator/` | `createOrchestrator(deps)` returns `step(input)`. The coordinator calls it once per round with the accepted results so far. It returns new jobs, or the final answer. |
| Verification | `server/verify.ts` | `gpuAgree`, `gpuShapeError`, `verifyFinding` |
| Kernel toolchain | `server/gpu/` | `createKernelToolchain().check(wgsl)` returns the Metal source or an error, using the Rust binary built from `server/gpu/translator` |
| Billing | `server/creem/` | `createBilling(deps)`: Creem catalog, checkout, wallets, batched settlement, meters, webhooks, and the `/api/billing/*` routes |
| Guaranteed tier | `server/verda/` | A `CloudRunner` that joins the pool as device `verda` of kind `cloud` |
| Workers | `apple/NightshiftKit`, `web/` | Mac, iPhone and iPad (Swift and Metal), and browsers (WebGPU) |

## Worker socket: `/ws/worker`

The socket carries JSON text frames.

- **Worker to server.**
  - `hello` comes first, with capabilities: kind, GPU and benchmark score, and LLM model and tier.
  - `status` follows whenever the status changes.
  - `progress` notes are sent during a job.
  - Exactly one `result` is sent per assignment.
- **Server to worker.**
  - `welcome`, with earnings so far.
  - `assign`: one job at a time per device.
  - `cancel`.
  - `settled` after verification, with `accepted` and `paidMicros`.
  - `ping` every 5 s, which the worker answers with `pong`.
- A worker that is silent for 12 s goes offline, and its lease is dispatched again.
- Swift clients omit optional fields instead of sending `null`, and the server reads a missing field as `null`.
- `status.state = "away"` means the owner is using the device or it is on battery. Nothing is assigned to an away device. If a device goes away mid-job, it loses the lease and the job moves to another device without a reputation penalty.

## Dashboard socket: `/ws/dash`

The server sends a full `snapshot` when a client connects, and again on every change (throttled to about five per second). It also sends discrete `event` messages for animation.

## HTTP

| Route | Purpose |
|---|---|
| `POST /api/tasks` `{ prompt }` | Creates a task and returns `{ taskId }`. It needs a positive wallet balance, otherwise 402. |
| `GET /api/tasks`, `GET /api/tasks/:id` | Task views |
| `GET /api/state` | Full `Snapshot` |
| `GET /api/jobs/:id/result` | Full `GpuResult` of an accepted `concat` job. Snapshots carry only `{ bytes, url }`. |
| `POST /k/search` `{ query, limit? }` | Keenable search for a worker. Needs `X-Lease`. |
| `POST /k/fetch` `{ url, maxChars? }` | Keenable page fetch for a worker. Needs `X-Lease`. Quotes are verified against exactly the returned `text`. |
| `GET /api/billing/packs`, `POST /api/billing/checkout` `{ packId }`, `GET /api/billing/return` | Credit packs and Creem checkout |
| `GET /api/billing/wallet`, `GET /api/billing/status`, `POST /api/billing/payout` `{ deviceId }`, `POST /api/billing/sync` | Wallets and settlement |
| `POST /api/billing/webhook` | Creem webhook (`creem-signature`) |
| `POST /api/billing/dev-topup` `{ micros }` | Development route |
| `GET /join` | The browser worker page. `GET /` redirects to it. |
| `GET /health` | Liveness |

## Task lifecycle

1. `POST /api/tasks` creates the task.
2. For round `r = 0, 1, ...`, the coordinator calls `orchestrator.step({ taskId, prompt, round, pool, jobs })`, where `jobs` holds every job so far with its accepted result.
3. In round 0 the orchestrator also classifies the task for acceptable use, and a declined task ends with no jobs.
4. The orchestrator returns either new `JobSpec`s or a final answer. The coordinator validates each spec. For `gpu` it also checks the kernel and stores the translated Metal source in the payload. It then creates the jobs and waits until each one is accepted or has failed.
5. The coordinator allows up to six rounds. The orchestrator forces an answer by round 3.

## Job kinds

### `gpu`

A WGSL compute kernel with a fixed interface:

```wgsl
struct Params { v: array<u32, 16> }
@group(0) @binding(0) var<storage, read> params: Params;
@group(0) @binding(1) var<storage, read_write> out: array<u32>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) { ... }
```

- Runners execute a job in chunks, and each chunk gets its own `params.v[0]` and `params.v[1]`.
  - `v[0]` is the number of invocations in this chunk. The kernel must return when `gid.x >= v[0]`.
  - `v[1]` is the index of the chunk's first item, so an item's index is `v[1] + gid.x`.
  - `v[2]` is the seed. `v[3..15]` are free for the kernel, and problem sizes go there.
- Every param is a `u32` on the wire. Floats are passed as their IEEE bits (`f32Bits` in `server/gpu`) and read with `bitcast<f32>`.
- `payload.n` is the job's total invocation count. Invocation `gid.x` writes `words` values at `out[gid.x * words ...]`.
- Randomness comes from an integer hash of `(seed, offset + i)`, never from time.
- `reduce: "sum"` adds each word position across all invocations as 64-bit integers on the CPU and returns `GpuResult.sum`. `reduce: "concat"` returns the whole buffer as little-endian base64 in `GpuResult.b64`.
- Integer arithmetic is bit-identical on every runtime. Floats can differ in the last bit between Metal and browsers, so kernels end in integer counts or decisions, and exact integer kernels use tolerance 0.
- **Agreement.**
  - `sum`: each element may differ by at most `tolerance` relatively.
  - `concat`: compared byte by byte; at most `floor(tolerance × bytes)` bytes may differ by more than 3 levels.
- **Dispatch.** The job goes to two distinct devices. On disagreement more devices are added, up to 6 attempts and at most 3 running at once. The largest agreeing group, weighted by reputation, is accepted if it has at least two devices and outweighs the rest. If no second device is available within 3 s, a single result is accepted on reputation.

### `read`

Fetch `payload.url` through the proxy with `maxChars`, answer `question`, and fill `fields`. The result is a `Finding`. This needs a model of tier `small` or better.

### `research`

Search through the proxy, pick pages, read up to `maxPages`, and answer. The result is a `Finding`. This needs tier `medium`.

### Findings

`Finding.evidence[]` holds `{ url, quote }` items. Each quote is a verbatim span of at least 20 characters from the page text. The comparison uses `normalizeForQuote` (lowercase, collapse whitespace) on both sides, with a looser pass that maps curly quotes, dashes, non-breaking spaces and markdown link syntax. The quote's URL must be a page the proxy served to that lease. A field may be `null` (not found), and then needs no quote.

## Image jobs

A picture is rendered by the pool as tiles: one `gpu` job per tile, with `reduce: "concat"` and `words: 1`.

- Each output word is one pixel packed as RGBA8, red in the lowest byte, alpha 255. Pixel `i` of a tile is at `x = x0 + i % w`, `y = y0 + i / w`, with the origin at the top left.
- The job key is `img:<name>:<W>x<H>:<x0>,<y0>,<w>,<h>`, for example `img:sky:1280x720:320,180,160,90`. Clients find tiles by this key and composite them as they are accepted.
- Params: `v[3]=W`, `v[4]=H`, `v[5]=x0`, `v[6]=y0`, `v[7]=w`. `v[8..15]` belong to the kernel.
- Kernels dither with an integer hash of the pixel index, so that devices agree. Two devices agree on a tile when at most a `tolerance` fraction of channel bytes differ by more than 3 levels.
- Snapshots never carry pixel data.

## Leases, backups and failure

- **Lease deadlines.** `gpu` 45 s, `read` 90 s, `research` 150 s.
- **Lost lease.** A lease is lost when the device disconnects, goes silent, goes away or passes its deadline. The job is dispatched again, and the device keeps its reputation.
- **Rejected result.** The result is unpaid and the device's reputation is multiplied by 0.6. After two rejections a `read` or `research` job is sent to Verda. A job fails after 4 failed attempts, or for `gpu` after 6 attempts.
- **Backups.** A slow attempt gets a backup copy:
  - `read` and `research` after 5 s, to Verda first;
  - `gpu` after the greater of 2 s and four times the task's median GPU attempt time.

  The first verified result wins, and the other attempt is cancelled unpaid and without penalty.

## Money

- **Pricing.** Each accepted job debits the requester by the price in `server/pricing.ts`.
  - `gpu` is paid per accepted device attempt: 50 credits, of which 40 go to the device and 10 to the platform.
  - `read` and `research` pay 80% to the device and 20% to the platform.
  - Jobs run on Verda cost three times as much.
- **Ledger first.** The SQLite ledger is written first.
- **Creem settlement.** Billing then settles each requester's queued charges to Creem every 2 s as one balanced customer-credits transaction, and sends one usage event per job to the Creem meters.
- **How people see amounts.**
  - Device owners see earnings as whole credits with thousands separators, for example "+800 credits".
  - Requesters see credits with the dollar amount beside them, for example "43,936 credits · $0.0439".
  - The rate, "1,000,000 credits = $1", is stated wherever credits are bought.
