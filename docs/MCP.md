# GalaxyAgents MCP server

`mcp/` is a [Model Context Protocol](https://modelcontextprotocol.io) server that lets Claude, or any MCP-compatible agent, use GalaxyAgents as tools. It talks to the coordinator's HTTP API (`/api/tasks`, `/api/state`), not to the presentation dashboard, and it runs over stdio so the agent starts it as a local subprocess.

```
Claude / agent  --stdio (MCP)-->  mcp/  --HTTP-->  coordinator (server/index.ts)
```

It is built on the official `@modelcontextprotocol/sdk` (1.x) and needs Node 20 or newer.

## Build

```sh
cd mcp
npm install
npm run build     # writes mcp/dist/
npm test          # builds, then runs the tests against a mocked API
```

## Configuration

All configuration is through environment variables. Nothing is read from disk and no secret is stored in the repo.

| Variable | Default | Purpose |
| --- | --- | --- |
| `GALAXY_AGENTS_URL` | `http://localhost:8790` | Base URL of the coordinator. |
| `GALAXY_AGENTS_TOKEN` | not set | Optional. Sent as `Authorization: Bearer <token>` on every request when set. |
| `GALAXY_AGENTS_TIMEOUT_MS` | `30000` | Timeout for one HTTP request to the coordinator. |

The token is never logged and never returned in a tool result.

## Tools

| Tool | Arguments | What it does |
| --- | --- | --- |
| `run_prompt` | `prompt`, `wait_seconds` (0-600, default 120) | Submits a prompt and waits for the answer. If the task is still running when the wait ends, it returns `finished: false` and the `taskId`. |
| `submit_task` | `prompt` | Submits a prompt and returns the `taskId` at once. |
| `get_task` | `task_id`, `wait_seconds` (0-600, default 0) | Returns a task's state, job progress, cost and, once done, the answer. Can block until it finishes. |
| `list_tasks` | `limit` (1-20, default 10) | Lists recent tasks, newest first. |
| `list_compute` | `include_offline` (default false) | Lists the pool's devices (kind, cores, RAM, GPU, LLM tier, idle/busy/away) with summary counts. |

`run_prompt` and `submit_task` each start a new task that is charged to the coordinator's wallet. The other three only read.

A task result looks like this:

```json
{
  "taskId": "t_ab12",
  "state": "done",
  "finished": true,
  "prompt": "how many moons does Mars have",
  "answer": "Two: Phobos and Deimos.",
  "jobs": { "total": 4, "accepted": 4, "failed": 0, "active": 0 },
  "latestNote": "writing the answer",
  "costMicros": 130,
  "createdAt": "2026-12-03T15:00:00.000Z",
  "finishedAt": "2026-12-03T15:01:00.000Z"
}
```

`state` is one of `planning`, `running`, `synthesizing`, `done`, `failed`. `costMicros` is in millionths of a dollar.

Coordinator errors come back as tool errors with the coordinator's message, the HTTP status and its `code` when it has one: `busy` and `rate_limited` (429), `insufficient_funds` (402), and `unreachable` when the coordinator cannot be contacted.

`list_compute` leaves out device owners, earnings and the ledger.

## Claude Code

```sh
claude mcp add galaxyagents \
  --env GALAXY_AGENTS_URL=http://localhost:8790 \
  --env GALAXY_AGENTS_TOKEN=your-token \
  -- node /absolute/path/to/GalaxyAgents/mcp/dist/src/index.js
```

Leave out the `GALAXY_AGENTS_TOKEN` line if the coordinator needs no token. Check it with `claude mcp list`, or `/mcp` inside a session.

To share it with everyone who clones the repo, put this in `.mcp.json` at the repo root instead. Claude Code expands `${VAR}` from your shell, so the token stays out of the file:

```json
{
  "mcpServers": {
    "galaxyagents": {
      "command": "node",
      "args": ["mcp/dist/src/index.js"],
      "env": {
        "GALAXY_AGENTS_URL": "${GALAXY_AGENTS_URL:-http://localhost:8790}",
        "GALAXY_AGENTS_TOKEN": "${GALAXY_AGENTS_TOKEN:-}"
      }
    }
  }
}
```

## Claude Desktop

Open Settings, Developer, Edit Config (`claude_desktop_config.json`), add the server and restart Claude Desktop:

```json
{
  "mcpServers": {
    "galaxyagents": {
      "command": "node",
      "args": ["/absolute/path/to/GalaxyAgents/mcp/dist/src/index.js"],
      "env": {
        "GALAXY_AGENTS_URL": "http://localhost:8790",
        "GALAXY_AGENTS_TOKEN": "your-token"
      }
    }
  }
}
```

Claude Desktop does not expand shell variables, so this file holds the real token. It lives in your user profile, outside the repo; do not commit it.

## Other MCP clients

Any client that can start a stdio server works: run `node mcp/dist/src/index.js` with the environment variables above. To try the tools by hand:

```sh
GALAXY_AGENTS_URL=http://localhost:8790 npx @modelcontextprotocol/inspector node mcp/dist/src/index.js
```

## Notes

- stdout carries the MCP protocol; the server logs one startup line to stderr.
- The server keeps no state. A `taskId` stays valid across restarts for as long as the coordinator remembers the task.
- A long task can outlast the client's own tool-call timeout. For those, use `submit_task` and then `get_task` with a `wait_seconds` shorter than that timeout.
