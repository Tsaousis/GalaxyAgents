interface BatteryLike extends EventTarget {
  charging: boolean;
  level: number;
}

interface WakeLockLike extends EventTarget {
  release(): Promise<void>;
}

export interface Power {
  charging: boolean | null;
  battery: number | null;
}

export function watchPower(changed: (power: Power) => void): void {
  const nav = navigator as Navigator & { getBattery?: () => Promise<BatteryLike> };
  if (typeof nav.getBattery !== "function") return;
  nav
    .getBattery()
    .then((battery) => {
      const report = () =>
        changed({
          charging: typeof battery.charging === "boolean" ? battery.charging : null,
          battery: Number.isFinite(battery.level) ? Math.round(battery.level * 100) / 100 : null,
        });
      battery.addEventListener("chargingchange", report);
      battery.addEventListener("levelchange", report);
      report();
    })
    .catch(() => undefined);
}

export function isVisible(): boolean {
  return document.visibilityState === "visible";
}

export function watchVisibility(changed: (visible: boolean) => void): void {
  document.addEventListener("visibilitychange", () => changed(isVisible()));
  addEventListener("pageshow", () => changed(isVisible()));
}

export function holdScreenAwake(): void {
  const nav = navigator as Navigator & { wakeLock?: { request(type: "screen"): Promise<WakeLockLike> } };
  if (!nav.wakeLock) return;
  let held: WakeLockLike | null = null;
  let asking = false;

  const acquire = () => {
    if (held || asking || !isVisible()) return;
    asking = true;
    nav
      .wakeLock!.request("screen")
      .then((lock) => {
        held = lock;
        lock.addEventListener("release", () => {
          if (held === lock) held = null;
        });
      })
      .catch(() => undefined)
      .finally(() => {
        asking = false;
      });
  };

  acquire();
  document.addEventListener("visibilitychange", acquire);
  addEventListener("pointerdown", acquire, { passive: true });
  addEventListener("focus", acquire);
}
