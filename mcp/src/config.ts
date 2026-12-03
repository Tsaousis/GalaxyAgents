export interface Config {
  baseUrl: string;
  token?: string;
  requestTimeoutMs: number;
}

export const DEFAULT_BASE_URL = "http://localhost:8790";

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const raw = (env.GALAXY_AGENTS_URL ?? "").trim() || DEFAULT_BASE_URL;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`GALAXY_AGENTS_URL is not a valid URL: ${raw}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`GALAXY_AGENTS_URL must be http or https: ${raw}`);
  }
  const token = (env.GALAXY_AGENTS_TOKEN ?? "").trim();
  const timeout = Number(env.GALAXY_AGENTS_TIMEOUT_MS);
  return {
    baseUrl: url.toString().replace(/\/+$/, ""),
    ...(token ? { token } : {}),
    requestTimeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : 30_000,
  };
}
