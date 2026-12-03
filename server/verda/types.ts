import type { Capabilities, JobBody, JobMetrics, WebPage, WebResult } from "../../shared/protocol";

export interface CloudJobContext {
  taskId: string;
  leaseId: string;
  deadline: number;
  signal: AbortSignal;
  search(query: string, limit: number): Promise<WebResult[]>;
  fetch(url: string, maxChars: number): Promise<WebPage>;
  progress(note: string): void;
}

export type CloudMetrics = JobMetrics & { costMicros: number; model: string; llmCalls: number; hedges: number; retries: number };

export interface CloudRunner {
  id: string;
  owner: string;
  capacity: number;
  caps(): Capabilities;
  run(body: JobBody, ctx: CloudJobContext): Promise<{ result: unknown; metrics: CloudMetrics }>;
}
