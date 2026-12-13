import type { z } from "zod";

/**
 * Safe localStorage helpers. Storage can throw (private mode, quota, disabled), and the
 * stored data can be stale or tampered with, so reads are validated with a schema.
 */
export function readStorage<T>(key: string, schema: z.ZodType<T>): T | undefined {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return undefined;
    const parsed = schema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export function writeStorage(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage full or disabled: the app still works, it just won't persist */
  }
}

export const STORAGE_KEYS = {
  cart: "shopwave.cart.v1",
  theme: "shopwave.theme",
  logoutSignal: "shopwave.logout",
} as const;
