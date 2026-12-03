export class CreemError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public body: unknown,
  ) {
    super(message);
  }
}

export interface CreemClient {
  base: string;
  testMode: boolean;
  request<T = any>(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<T>;
}

export function creemBase(): string {
  const override = process.env.CREEM_API_BASE;
  if (override) return override.replace(/\/$/, "");
  return "https://test-api.creem.io";
}

function errorCode(body: any): { code: string; message: string } {
  if (body && typeof body === "object") {
    if (body.error && typeof body.error === "object") {
      return { code: String(body.error.code ?? body.error.type ?? "error"), message: String(body.error.message ?? "") };
    }
    const msg = Array.isArray(body.message) ? body.message.join("; ") : String(body.message ?? body.error ?? "");
    return { code: String(body.code ?? body.error ?? "error"), message: msg };
  }
  return { code: "error", message: String(body ?? "") };
}

export function createClient(key: string): CreemClient {
  const base = creemBase();
  return {
    base,
    testMode: base.includes("test-api"),
    async request(method, path, body, headers) {
      let lastErr: unknown;
      for (let attempt = 0; attempt < 3; attempt++) {
        let res: Response;
        try {
          res = await fetch(base + path, {
            method,
            headers: {
              "x-api-key": key,
              "content-type": "application/json",
              "user-agent": "nightshift-server/1.0",
              ...headers,
            },
            body: body === undefined ? undefined : JSON.stringify(body),
            signal: AbortSignal.timeout(15_000),
          });
        } catch (e) {
          lastErr = e;
          await Bun.sleep(300 * (attempt + 1));
          continue;
        }
        const text = await res.text();
        let parsed: any = null;
        try {
          parsed = text ? JSON.parse(text) : null;
        } catch {
          parsed = text;
        }
        if (res.ok) return parsed;
        if (res.status === 429 || res.status >= 500) {
          const wait = Math.min(Number(res.headers.get("retry-after") ?? 1) * 1000, 5000);
          lastErr = new CreemError(res.status, errorCode(parsed).code, `${method} ${path} -> ${res.status}`, parsed);
          await Bun.sleep(Math.max(wait, 300));
          continue;
        }
        const { code, message } = errorCode(parsed);
        throw new CreemError(res.status, code, `${method} ${path} -> ${res.status} ${code}: ${message}`, parsed);
      }
      throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
    },
  };
}
