const deviceIdKey = "nightshift.deviceId";
const ownerKey = "nightshift.owner";

const adjectives = [
  "Quiet", "Amber", "Polar", "Frost", "Silver", "Still", "Drifting", "Northern", "Midnight", "Pale",
  "Distant", "Silent", "Clear", "Wandering", "Lunar", "Deep", "Slow", "Bright", "Hollow", "Velvet",
];

const animals = [
  "Fox", "Lynx", "Hare", "Owl", "Tern", "Seal", "Wolf", "Reindeer", "Raven", "Otter",
  "Ermine", "Puffin", "Walrus", "Narwhal", "Orca", "Moose", "Gull", "Eider", "Marten", "Petrel",
];

function readStored(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStored(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    return;
  }
}

function randomWords(count: number): Uint32Array {
  const words = new Uint32Array(count);
  crypto.getRandomValues(words);
  return words;
}

function freshDeviceId(): string {
  return "web-" + Array.from(randomWords(3), (word) => word.toString(36).padStart(7, "0")).join("").slice(0, 16);
}

function freshOwner(): string {
  const [first, second] = randomWords(2);
  return `${adjectives[first! % adjectives.length]} ${animals[second! % animals.length]}`;
}

export function cleanOwner(raw: string): string {
  return raw.replace(/\s+/g, " ").trim().slice(0, 24);
}

export function loadDeviceId(): string {
  const stored = readStored(deviceIdKey);
  if (stored && /^[\w.-]{4,64}$/.test(stored)) return stored;
  const created = freshDeviceId();
  writeStored(deviceIdKey, created);
  return created;
}

export function saveDeviceId(deviceId: string): void {
  writeStored(deviceIdKey, deviceId);
}

export function loadOwner(): string {
  const stored = cleanOwner(readStored(ownerKey) ?? "");
  if (stored) return stored;
  const created = freshOwner();
  writeStored(ownerKey, created);
  return created;
}

export function saveOwner(owner: string): void {
  writeStored(ownerKey, owner);
}

interface ClientHints {
  getHighEntropyValues(hints: string[]): Promise<{ model?: string; platformVersion?: string }>;
}

function browserOf(ua: string): { browser: string; version: string } {
  const pick = (pattern: RegExp, browser: string) => {
    const match = ua.match(pattern);
    return match ? { browser, version: match.slice(1).find((part) => part) ?? "" } : null;
  };
  return (
    pick(/EdgiOS\/(\d+)|EdgA\/(\d+)|Edg\/(\d+)/, "Edge") ??
    pick(/CriOS\/(\d+)/, "Chrome") ??
    pick(/FxiOS\/(\d+)/, "Firefox") ??
    pick(/SamsungBrowser\/(\d+)/, "Samsung Internet") ??
    pick(/OPR\/(\d+)|OPiOS\/(\d+)/, "Opera") ??
    pick(/Firefox\/(\d+)/, "Firefox") ??
    pick(/Chrome\/(\d+)/, "Chrome") ??
    pick(/Version\/(\d+)[\d.]*.*Safari/, "Safari") ??
    { browser: "Browser", version: "" }
  );
}

async function hintsWithin(ms: number): Promise<{ model?: string; platformVersion?: string }> {
  const hints = (navigator as Navigator & { userAgentData?: ClientHints }).userAgentData;
  if (!hints?.getHighEntropyValues) return {};
  const timeout = new Promise<{}>((resolve) => setTimeout(() => resolve({}), ms));
  return Promise.race([hints.getHighEntropyValues(["model", "platformVersion"]).catch(() => ({})), timeout]);
}

export async function describeDevice(): Promise<{ name: string; platform: string }> {
  const ua = navigator.userAgent;
  const touchMac = /Macintosh/.test(ua) && navigator.maxTouchPoints > 1;
  const { browser, version } = browserOf(ua);
  const iosVersion = ua.match(/OS (\d+)_(\d+)/);
  const safariVersion = browser === "Safari" ? Number(version) : 0;

  if (/iPhone|iPod/.test(ua) || /iPad/.test(ua) || touchMac) {
    const model = /iPhone|iPod/.test(ua) ? "iPhone" : "iPad";
    const osName = model === "iPhone" ? "iOS" : "iPadOS";
    const major = safariVersion >= 26 ? String(safariVersion) : iosVersion ? `${iosVersion[1]}.${iosVersion[2]}` : "";
    return { name: `${model} · ${browser}`, platform: major ? `${osName} ${major}` : osName };
  }

  if (/Android/.test(ua)) {
    const hints = await hintsWithin(400);
    const model = hints.model?.trim() || "Android";
    const uaVersion = ua.match(/Android (\d+)/)?.[1];
    const major = hints.platformVersion?.split(".")[0] || uaVersion || "";
    return { name: `${model} · ${browser}`, platform: major ? `Android ${major}` : "Android" };
  }

  if (/Macintosh/.test(ua)) return { name: `Mac · ${browser}`, platform: "macOS" };
  if (/Windows/.test(ua)) return { name: `Windows PC · ${browser}`, platform: "Windows" };
  if (/CrOS/.test(ua)) return { name: `Chromebook · ${browser}`, platform: "ChromeOS" };
  if (/Linux/.test(ua)) return { name: `Linux PC · ${browser}`, platform: "Linux" };
  return { name: browser, platform: "web" };
}

export function hardware(): { cores: number; ramGb: number } {
  const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
  return {
    cores: Number.isFinite(navigator.hardwareConcurrency) ? navigator.hardwareConcurrency : 0,
    ramGb: typeof memory === "number" && Number.isFinite(memory) ? memory : 0,
  };
}
