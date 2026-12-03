import type { Config } from "./config.js";

export type TaskState = "planning" | "running" | "synthesizing" | "done" | "failed";

export interface JobView {
  id: string;
  kind: string;
  title: string;
  state: string;
  attempts?: { deviceId: string; state: string }[];
  verification?: { method: string; ok: boolean; detail: string };
}

export interface TaskView {
  id: string;
  prompt: string;
  state: TaskState;
  notes: { t: number; text: string }[];
  jobs: JobView[];
  answer?: string;
  error?: string;
  cost: { providerMicros: number; platformMicros: number; frontierEquivMicros: number; orchestratorMicros: number };
  createdAt: number;
  finishedAt?: number;
}

export interface DeviceView {
  id: string;
  caps: {
    kind: string;
    name: string;
    platform: string;
    cores: number;
    ramGb: number;
    llm: { model: string; tier: string; tokPerSec: number } | null;
    gpu: { name: string; score: number } | null;
  };
  status: { state: "idle" | "busy" | "away" };
  online: boolean;
  reputation: number;
  currentJobId?: string;
}

export interface Snapshot {
  devices: DeviceView[];
  tasks: TaskView[];
  wallet?: { account: string; balanceMicros: number };
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class GalaxyClient {
  constructor(
    private readonly config: Config,
    private readonly fetchImpl: FetchLike = fetch,
  ) {}

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (this.config.token) headers.Authorization = `Bearer ${this.config.token}`;
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.config.baseUrl}${path}`, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(this.config.requestTimeoutMs),
      });
    } catch (e) {
      throw new ApiError(`Could not reach the GalaxyAgents coordinator at ${this.config.baseUrl}: ${(e as Error).message}`, 0, "unreachable");
    }
    const text = await res.text();
    let data: unknown;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!res.ok) {
      const err = (data ?? {}) as { error?: unknown; code?: unknown };
      const message = typeof err.error === "string" ? err.error : `HTTP ${res.status} from ${method} ${path}`;
      throw new ApiError(message, res.status, typeof err.code === "string" ? err.code : undefined);
    }
    if (data === null) throw new ApiError(`${method} ${path} did not return JSON`, res.status, "bad_response");
    return data as T;
  }

  async createTask(prompt: string): Promise<string> {
    const out = await this.request<{ taskId?: unknown }>("POST", "/api/tasks", { prompt });
    if (typeof out.taskId !== "string" || !out.taskId) throw new ApiError("The coordinator did not return a task id", 200, "bad_response");
    return out.taskId;
  }

  getTask(id: string): Promise<TaskView> {
    return this.request<TaskView>("GET", `/api/tasks/${encodeURIComponent(id)}`);
  }

  async listTasks(): Promise<TaskView[]> {
    const out = await this.request<{ tasks?: TaskView[] }>("GET", "/api/tasks");
    return Array.isArray(out.tasks) ? out.tasks : [];
  }

  getState(): Promise<Snapshot> {
    return this.request<Snapshot>("GET", "/api/state");
  }
}
