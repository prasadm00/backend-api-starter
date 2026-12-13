import type { ApiError } from "@/types/api";

export function isApiError(e: unknown): e is ApiError {
  return typeof e === "object" && e !== null && "code" in e && "message" in e && "status" in e;
}

/** Extracts a user-facing message from anything a request or promise can reject with. */
export function errorMessage(e: unknown, fallback = "Something went wrong."): string {
  if (isApiError(e)) return e.message;
  if (e instanceof Error) return e.message;
  return fallback;
}
