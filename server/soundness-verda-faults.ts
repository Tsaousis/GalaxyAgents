import { createVerdaInference } from "./verda/inference";
import { newUsage, runRead } from "./verda/jobs";

const scenario = process.argv[2] ?? "hang";
let requests = 0;
let aborted = 0;
let open = 0;
const models: string[] = [];
const rejections: string[] = [];
process.on("unhandledRejection", (e) => rejections.push(String(e)));
process.on("uncaughtException", (e) => rejections.push(`uncaught ${String(e)}`));

const pageText =
  "Acme Robotics was founded in 2014 in Oslo by Ingrid Larsen. The company builds warehouse robots and employs 240 people. " +
  "Its headquarters moved to Tromso in 2021 after a funding round of 30 million dollars led by Northern Capital.";

function completion(content: string | null): Response {
  return Response.json({ choices: [{ message: { content } }], usage: { prompt_tokens: 100, completion_tokens: 50 } });
}

const fake = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  idleTimeout: 60,
  async fetch(req) {
    requests++;
    open++;
    const body: any = await req.json();
    models.push(body.model);
    req.signal.addEventListener("abort", () => {
      aborted++;
    });
    try {
      if (scenario === "hang" || scenario === "cancel") {
        await Bun.sleep(30_000);
        return completion("{}");
      }
      if (scenario === "error") return new Response("upstream exploded", { status: 500 });
      if (scenario === "garbage") return completion("Sure! The company was founded in 2014.");
      if (scenario === "empty") return completion(null);
      if (scenario === "truncated") return completion('{"fields":{"founded_year":{"value":"2014","quote":"Acme Robotics was founded in 2014 in Oslo by Ingrid Larsen."},"employees":{"value":"240","quote":"The company builds warehouse robots and emp');
      if (scenario === "wrong-shape") return completion('{"fields":[1,2,3],"summary":{"a":1}}');
      if (scenario === "fake-quote") return completion('{"fields":{"founded_year":{"value":"1999","quote":"Acme Robotics was founded in 1999 in Bergen by nobody at all."},"employees":{"value":"240","quote":"employs 240 people"}},"summary":"Founded 1999."}');
      if (scenario === "slow-first") {
        if (requests === 1) await Bun.sleep(30_000);
        return completion('{"fields":{"founded_year":{"value":"2014","quote":"Acme Robotics was founded in 2014 in Oslo by Ingrid Larsen."},"employees":{"value":"240","quote":"The company builds warehouse robots and employs 240 people."}},"summary":"Founded in 2014."}');
      }
      return completion('{"fields":{"founded_year":{"value":"2014","quote":"Acme Robotics was founded in 2014 in Oslo by Ingrid Larsen."},"employees":{"value":"240","quote":"The company builds warehouse robots and employs 240 people."}},"summary":"Founded in 2014."}');
    } finally {
      open--;
    }
  },
});

const llm = createVerdaInference({ apiKey: "fake", model: "deepseek-4-1-flash-1017", baseUrl: `http://127.0.0.1:${fake.port}` });
const control = new AbortController();
const notes: string[] = [];
const ctx = {
  taskId: "t1",
  leaseId: "l1",
  deadline: Date.now() + 90_000,
  signal: control.signal,
  search: async () => [],
  fetch: async (url: string) => ({ url, title: "Acme", text: pageText }),
  progress: (n: string) => void notes.push(n),
};
if (scenario === "cancel") setTimeout(() => control.abort(new Error("lease ended")), 700);

const started = Date.now();
let outcome: unknown;
try {
  outcome = { ok: true, finding: await runRead(llm, { url: "https://acme.example/about", question: "When was Acme founded and how many employees?", fields: ["founded_year", "employees"], maxChars: 4000 } as any, ctx as any, newUsage()) };
} catch (e) {
  outcome = { ok: false, error: String((e as Error)?.message ?? e) };
}
const ms = Date.now() - started;
await Bun.sleep(400);
console.log(JSON.stringify({ scenario, ms, requests, models, abortedSeenByServer: aborted, stillOpenOnServer: open, outcome, rejections }, null, 1));
fake.stop(true);
process.exit(0);
