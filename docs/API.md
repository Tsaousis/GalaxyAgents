# GalaxyAgents Tasks API (v1)

Submit a prompt over HTTP and get back the same distributed, verified result that `/dash` shows. The API is a thin layer over the coordinator's task engine: a task created here is planned, split into jobs, run on the device pool, verified and billed exactly like one typed into the dashboard, and it appears live in `/dash` while it runs.

- Base URL: your `PUBLIC_URL`, for example `https://pool.example.com`
- Machine-readable contract: [`docs/openapi.json`](openapi.json), also served at `GET /api/v1/openapi.json`
- All bodies are JSON. Times are ISO 8601 UTC. Money is in micros (millionths of a US dollar).

## Configuration

Set these in `.env` on the server. Never commit real keys.

| Variable | Meaning |
|---|---|
| `API_KEYS` | Comma-separated bearer keys, one per integration. When empty, `/api/v1` accepts unauthenticated requests (fine on localhost, not on a public URL). Generate one with `openssl rand -hex 32`. |
| `API_CORS_ORIGINS` | Comma-separated browser origins allowed to call `/api/v1`, for example `https://app.example.com`. Empty or `*` allows any origin. Server-to-server calls are not affected by CORS. |

Rotate a key by adding the new one to `API_KEYS`, restarting, moving the integration over, then removing the old one.

## Authentication

```
Authorization: Bearer <key>
```

`X-API-Key: <key>` is accepted as an alternative. `GET /api/v1` and `GET /api/v1/openapi.json` need no key. All keys share the server's one wallet and can read each other's tasks.

## Endpoints

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/api/v1/tasks` | Submit a prompt. Returns `202` with the task and its status URL. |
| `GET` | `/api/v1/tasks/{id}` | Read a task. Poll until `finished` is `true`. |
| `GET` | `/api/v1/tasks?limit=20` | Recent tasks, newest first, without per-job detail. |
| `GET` | `/api/v1/openapi.json` | OpenAPI 3.1 document. |

### Submit a prompt

```sh
curl -sS -X POST "$BASE/api/v1/tasks" \
  -H "Authorization: Bearer $GALAXYAGENTS_API_KEY" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: $(uuidgen)" \
  -d '{"prompt": "Compare the three largest EU cloud providers on GPU pricing."}'
```

`202 Accepted`, with a `Location` header pointing at the task:

```json
{
  "id": "t_mip9x2k400a7fq",
  "object": "task",
  "status": "planning",
  "finished": false,
  "prompt": "Compare the three largest EU cloud providers on GPU pricing.",
  "answer": null,
  "error": null,
  "created_at": "2026-12-03T16:00:00.000Z",
  "finished_at": null,
  "progress": { "jobs_total": 0, "jobs_accepted": 0, "jobs_failed": 0, "devices": 0 },
  "verification": { "jobs_verified": 0, "by_redundancy": 0, "by_evidence": 0 },
  "cost": { "provider_micros": 0, "platform_micros": 0, "orchestrator_micros": 0, "total_micros": 0, "frontier_equivalent_micros": 0 },
  "notes": [],
  "jobs": [],
  "links": {
    "self": "https://pool.example.com/api/v1/tasks/t_mip9x2k400a7fq",
    "dashboard": "https://pool.example.com/dash"
  }
}
```

Body: `{"prompt": string}`, 1 to 8000 characters after trimming, at most 64 KB. Unknown fields are ignored.

`Idempotency-Key` (optional, up to 255 characters): retrying with the same key within 24 hours returns the original task with `Idempotent-Replayed: true` instead of starting and charging a second one. The same key with a different prompt is a `409`. Keys are kept in memory and are forgotten when the server restarts.

### Poll for the result

```sh
curl -sS "$BASE/api/v1/tasks/$TASK_ID" -H "Authorization: Bearer $GALAXYAGENTS_API_KEY"
```

`status` moves through `planning`, `running`, `synthesizing` and ends at `done` or `failed`. When `finished` is `true`:

- `done`: `answer` holds the final text.
- `failed`: `error` is `{"code": "task_failed", "message": "..."}` and `answer` is `null`.

`jobs` lists every unit of work: its `kind` (`gpu`, `read`, `research`), the `devices` that ran it, how it was verified (`verification.method` is `redundancy` when independent devices agreed, `evidence` when quotes were checked against the source page), its `result`, and a `result_url` for the full payload. `progress` and `verification` summarise them. `cost.total_micros` is what the wallet was charged.

### Wait instead of polling (synchronous convenience)

Add `?wait=N` (0 to 90 seconds) to either call. The request is held open until the task finishes or the time is up.

```sh
# One call: 200 with the finished task, or 202 if it is still running after 60 s
curl -sS -X POST "$BASE/api/v1/tasks?wait=60" \
  -H "Authorization: Bearer $GALAXYAGENTS_API_KEY" -H "Content-Type: application/json" \
  -d '{"prompt": "What does an H100 cost per hour on Verda?"}'

# Long poll until done
until curl -sS "$BASE/api/v1/tasks/$TASK_ID?wait=60" -H "Authorization: Bearer $GALAXYAGENTS_API_KEY" \
  | tee /tmp/task.json | jq -e .finished >/dev/null; do :; done
jq -r .answer /tmp/task.json
```

## Errors

Every error has the same shape and an `X-Request-Id` header that matches `request_id`:

```json
{ "error": { "code": "invalid_request", "message": "prompt must not be empty.", "param": "prompt", "request_id": "req_3f0c9a1b2d4e5f6a7b8c" } }
```

| HTTP | `code` | When |
|---|---|---|
| 400 | `invalid_json` | The body is not JSON. |
| 400 | `invalid_request` | A field or query parameter is missing or out of range (`param` names it). |
| 401 | `unauthorized` | Missing or wrong API key. |
| 402 | `insufficient_funds` | The wallet is empty. Top up, then retry. |
| 404 | `task_not_found`, `not_found` | Unknown task id or path. |
| 405 | `method_not_allowed` | See the `Allow` header. |
| 409 | `idempotency_conflict` | `Idempotency-Key` reused with a different prompt. |
| 413 | `payload_too_large` | Body over 64 KB. |
| 415 | `unsupported_media_type` | `Content-Type` is not `application/json`. |
| 429 | `busy` | The pool already runs 2 tasks. Retry after `Retry-After` seconds. |
| 429 | `rate_limited` | More than 3 submissions a minute from one API key (or one IP when no keys are configured). |
| 500 | `internal_error` | Report the `request_id`. |

## Limits

- 2 tasks run at once across the whole pool; further submissions get `429 busy`.
- 3 submissions a minute per API key. Reads are not limited.
- Tasks are stored in SQLite and stay readable by id after a restart. A task that was running when the server restarted is marked `failed`.

## Compatibility

The dashboard's own routes (`/api/tasks`, `/api/state`, `/api/jobs/...`, `/ws/dash`) are unchanged and stay unauthenticated; `API_KEYS` and `API_CORS_ORIGINS` apply to `/api/v1` only. If you expose the server publicly and want submissions to require a key, put the unversioned routes behind your reverse proxy.

## Tests

```sh
cd server && bun install && cd ..
bun test server/api
```

The tests start a real coordinator with simulated devices and a stand-in planner, and cover the 202/poll flow, distribution and verification, `wait`, validation, auth, CORS, rate limits, idempotency, the empty wallet, restart persistence and the legacy dashboard routes.
