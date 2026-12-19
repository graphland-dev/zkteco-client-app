import { useSyncExternalStore } from "react";

/** How long the device configuration stays editable after it is unlocked. */
export const CONFIG_UNLOCK_MS = 2 * 60 * 1000;

let unlockedUntil: number | null = null;
let timer: number | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

export function lockConfig(): void {
  unlockedUntil = null;
  if (timer !== null) window.clearInterval(timer);
  timer = null;
  emit();
}

export function unlockConfig(): void {
  unlockedUntil = Date.now() + CONFIG_UNLOCK_MS;
  if (timer === null) {
    // Ticks once a second so the countdown stays current, then re-locks.
    timer = window.setInterval(() => {
      if (unlockedUntil !== null && Date.now() >= unlockedUntil) lockConfig();
      else emit();
    }, 1000);
  }
  emit();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function secondsLeft(): number {
  if (unlockedUntil === null) return 0;
  return Math.max(0, Math.ceil((unlockedUntil - Date.now()) / 1000));
}

/** Device configuration is locked unless it was unlocked from Settings recently. */
export function useConfigLock(): { locked: boolean; secondsLeft: number } {
  const seconds = useSyncExternalStore(subscribe, secondsLeft);
  return { locked: seconds === 0, secondsLeft: seconds };
}

export function formatCountdown(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}
