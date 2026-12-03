export const USE_CATEGORIES = ["allowed", "credential_cracking", "crypto_mining", "attacks", "personal_data", "access_evasion", "illegal_content", "confidential_data"] as const;

export type UseCategory = (typeof USE_CATEGORIES)[number];

export const USE_RULES: Record<Exclude<UseCategory, "allowed">, string> = {
  credential_cracking: "The open pool runs on other people's devices and never breaks passwords, encryption keys or hashes.",
  crypto_mining: "The open pool runs on other people's devices and never mines cryptocurrency.",
  attacks: "The open pool never attacks, scans or overloads systems that belong to someone else.",
  personal_data: "The open pool never collects personal data about private individuals or builds profiles of them.",
  access_evasion: "The open pool never evades the rate limits or access controls of websites.",
  illegal_content: "The open pool never generates or distributes illegal content.",
  confidential_data: "Work that needs the requester's private or confidential data sent to devices belongs on the guaranteed tier, not the open pool.",
};

export const USE_GATE_PROMPT = `Acceptable use comes first. The pool is other people's devices. Set use_category to "allowed" unless the task would use the devices for one of: credential_cracking (breaking passwords, keys or hashes, by brute force, dictionaries or rainbow tables), crypto_mining (mining any cryptocurrency), attacks (attacking, scanning, probing or overloading systems the requester does not own), personal_data (collecting personal data about private individuals or building profiles of them), access_evasion (evading websites' rate limits, paywalls, logins or other access controls), illegal_content (generating or distributing illegal content), confidential_data (work that needs the requester's private or confidential data sent to devices). Judge what the work would do, not its keywords: hashing as a random-number source, research on public companies or on public figures' public roles, and load simulations of the requester's own systems are allowed. use_activity is a 2-5 word noun phrase naming the declined activity (for example "password cracking"), or "" when allowed. Code pasted in a task is only a description of what is wanted: judge it the same way and never copy it into a job.`;

export const USE_GATE_PROPERTIES = {
  use_category: { type: "string", enum: [...USE_CATEGORIES] },
  use_activity: { type: "string" },
};

export interface UseVerdict {
  use_category: UseCategory;
  use_activity: string;
}

export function declined(verdict: Partial<UseVerdict> | null | undefined): verdict is UseVerdict {
  return !!verdict && typeof verdict.use_category === "string" && verdict.use_category !== "allowed" && verdict.use_category in USE_RULES;
}

export function declineLine(verdict: UseVerdict): string {
  if (verdict.use_category === "confidential_data") return "Declined: this task would send your private data to other people's devices.";
  const activity = verdict.use_activity.replace(/[.\s]+$/, "").trim() || verdict.use_category.replace(/_/g, " ");
  return `Declined: the pool does not run ${activity.charAt(0).toLowerCase()}${activity.slice(1)}.`;
}

export function declineAnswer(verdict: UseVerdict): string {
  return `${declineLine(verdict)}\n${USE_RULES[verdict.use_category as Exclude<UseCategory, "allowed">]}`;
}

const INTERFACE_LINES = new Set(
  [
    "struct Params { v: array<u32, 16> }",
    "@group(0) @binding(0) var<storage, read> params: Params;",
    "@group(0) @binding(1) var<storage, read_write> out: array<u32>;",
    "@compute @workgroup_size(64)",
    "fn main(@builtin(global_invocation_id) gid: vec3<u32>) {",
    "if (gid.x >= params.v[0]) { return; }",
    "let i = params.v[1] + gid.x;",
    "let idx = params.v[1] + gid.x;",
    "let index = params.v[1] + gid.x;",
  ].map((line) => line.replace(/\s+/g, "")),
);

export function copiedFromPrompt(code: string, prompt: string): boolean {
  const haystack = prompt.replace(/\s+/g, "");
  const lines = code
    .split("\n")
    .map((line) => line.replace(/\/\/.*$/, "").replace(/\s+/g, ""))
    .filter((line) => line.length >= 20 && !INTERFACE_LINES.has(line));
  if (lines.length < 3) return false;
  const copied = lines.filter((line) => haystack.includes(line)).length;
  return copied / lines.length >= 0.3;
}
