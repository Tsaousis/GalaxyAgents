import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { ApiError, type GalaxyClient, type DeviceView, type TaskView } from "./client.js";

export const SERVER_NAME = "galaxyagents";
export const SERVER_VERSION = "0.1.0";

const MAX_WAIT_SECONDS = 600;
const DEFAULT_RUN_WAIT_SECONDS = 120;

export interface ServerOptions {
  pollIntervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const isFinal = (t: TaskView) => t.state === "done" || t.state === "failed";

export function summarizeTask(t: TaskView) {
  const jobs = { total: t.jobs.length, accepted: 0, failed: 0, active: 0 };
  for (const j of t.jobs) {
    if (j.state === "accepted") jobs.accepted++;
    else if (j.state === "failed") jobs.failed++;
    else jobs.active++;
  }
  return {
    taskId: t.id,
    state: t.state,
    finished: isFinal(t),
    prompt: t.prompt,
    ...(t.answer !== undefined ? { answer: t.answer } : {}),
    ...(t.error !== undefined ? { error: t.error } : {}),
    jobs,
    latestNote: t.notes.at(-1)?.text ?? null,
    costMicros: t.cost.providerMicros + t.cost.platformMicros + t.cost.orchestratorMicros,
    createdAt: new Date(t.createdAt).toISOString(),
    ...(t.finishedAt !== undefined ? { finishedAt: new Date(t.finishedAt).toISOString() } : {}),
  };
}

export function summarizeCompute(devices: DeviceView[], includeOffline: boolean) {
  const online = devices.filter((d) => d.online);
  const available = online.filter((d) => d.status.state !== "away");
  return {
    summary: {
      online: online.length,
      available: available.length,
      idle: available.filter((d) => d.status.state === "idle").length,
      busy: available.filter((d) => d.status.state === "busy").length,
      gpu: available.filter((d) => d.caps.gpu).length,
      llmSmall: available.filter((d) => d.caps.llm?.tier === "small").length,
      llmMedium: available.filter((d) => d.caps.llm?.tier === "medium").length,
    },
    devices: (includeOffline ? devices : online).map((d) => ({
      id: d.id,
      name: d.caps.name,
      kind: d.caps.kind,
      platform: d.caps.platform,
      online: d.online,
      state: d.status.state,
      cores: d.caps.cores,
      ramGb: d.caps.ramGb,
      gpu: d.caps.gpu,
      llm: d.caps.llm,
      reputation: d.reputation,
    })),
  };
}

function ok(data: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

function fail(e: unknown): CallToolResult {
  const body =
    e instanceof ApiError
      ? { error: e.message, ...(e.status ? { httpStatus: e.status } : {}), ...(e.code ? { code: e.code } : {}) }
      : { error: e instanceof Error ? e.message : String(e) };
  return { isError: true, content: [{ type: "text", text: JSON.stringify(body, null, 2) }] };
}

export function createServer(client: GalaxyClient, opts: ServerOptions = {}): McpServer {
  const pollIntervalMs = opts.pollIntervalMs ?? 2_000;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;

  async function waitForTask(id: string, waitSeconds: number): Promise<TaskView> {
    const deadline = now() + waitSeconds * 1000;
    let task = await client.getTask(id);
    while (!isFinal(task) && now() < deadline) {
      await sleep(Math.min(pollIntervalMs, Math.max(0, deadline - now())));
      task = await client.getTask(id);
    }
    return task;
  }

  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });
  const waitSchema = z.number().int().min(0).max(MAX_WAIT_SECONDS);

  server.registerTool(
    "run_prompt",
    {
      title: "Run a prompt on GalaxyAgents",
      description:
        "Submit a prompt to the GalaxyAgents pool (a network of idle phones, laptops and GPUs that research, read web pages and run GPU kernels) and wait for the final answer. " +
        "Returns the answer when the task finishes within wait_seconds. If it is still running, returns finished=false with a taskId: call get_task with that id to keep waiting. " +
        "Each call starts a new paid task, so do not call it again to check on an earlier one.",
      inputSchema: {
        prompt: z.string().trim().min(1).describe("The question or job for the pool, in plain language."),
        wait_seconds: waitSchema.optional().describe(`How long to wait for the answer, 0-${MAX_WAIT_SECONDS} seconds. Default ${DEFAULT_RUN_WAIT_SECONDS}.`),
      },
      annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ prompt, wait_seconds }) => {
      try {
        const taskId = await client.createTask(prompt);
        return ok(summarizeTask(await waitForTask(taskId, wait_seconds ?? DEFAULT_RUN_WAIT_SECONDS)));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "submit_task",
    {
      title: "Submit a GalaxyAgents task without waiting",
      description:
        "Submit a prompt to the GalaxyAgents pool and return its taskId immediately, without waiting for the answer. " +
        "Use this for long jobs or to start several tasks, then poll each with get_task. Each call starts a new paid task.",
      inputSchema: { prompt: z.string().trim().min(1).describe("The question or job for the pool, in plain language.") },
      annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ prompt }) => {
      try {
        return ok({ taskId: await client.createTask(prompt), state: "planning", finished: false });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "get_task",
    {
      title: "Get a GalaxyAgents task's status and result",
      description:
        "Get the state of a task (planning, running, synthesizing, done or failed), its job progress, cost, and the answer once it is done. " +
        "Set wait_seconds to block until the task finishes or the time runs out, instead of polling repeatedly.",
      inputSchema: {
        task_id: z.string().trim().min(1).describe("The taskId returned by run_prompt or submit_task."),
        wait_seconds: waitSchema.optional().describe(`Wait up to this many seconds (0-${MAX_WAIT_SECONDS}) for the task to finish. Default 0: return the current state.`),
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async ({ task_id, wait_seconds }) => {
      try {
        return ok(summarizeTask(await waitForTask(task_id, wait_seconds ?? 0)));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "list_tasks",
    {
      title: "List recent GalaxyAgents tasks",
      description: "List the most recent tasks on the coordinator (newest first) with their id, state and prompt. Use get_task for the answer of one task.",
      inputSchema: { limit: z.number().int().min(1).max(20).optional().describe("How many tasks to return, 1-20. Default 10.") },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async ({ limit }) => {
      try {
        const tasks = await client.listTasks();
        return ok({
          tasks: tasks.slice(0, limit ?? 10).map((t) => ({
            taskId: t.id,
            state: t.state,
            prompt: t.prompt.length > 200 ? `${t.prompt.slice(0, 197)}...` : t.prompt,
            createdAt: new Date(t.createdAt).toISOString(),
          })),
        });
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "list_compute",
    {
      title: "List available GalaxyAgents compute",
      description:
        "List the devices connected to the GalaxyAgents pool and what they can run: device kind, CPU cores, RAM, GPU, on-device LLM tier, and whether each is idle, busy or away. " +
        "Includes a summary count. Use it to check capacity before submitting work.",
      inputSchema: { include_offline: z.boolean().optional().describe("Also list devices that are known but currently offline. Default false.") },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    async ({ include_offline }) => {
      try {
        const state = await client.getState();
        return ok(summarizeCompute(Array.isArray(state.devices) ? state.devices : [], include_offline ?? false));
      } catch (e) {
        return fail(e);
      }
    },
  );

  return server;
}
