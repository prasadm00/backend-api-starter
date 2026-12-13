import type { FieldValues, Path, UseFormSetError } from "react-hook-form";
import { isApiError } from "./errors";

/**
 * Puts server-side validation errors (422 `{ errors: [{ field, message }] }`) onto the
 * matching form fields. Anything that doesn't map to a field becomes a form-level error.
 * Returns true when the error was handled.
 */
export function applyServerErrors<T extends FieldValues>(
  error: unknown,
  setError: UseFormSetError<T>,
  knownFields: readonly Path<T>[],
): boolean {
  if (!isApiError(error)) return false;
  let mapped = false;
  for (const fe of error.fieldErrors ?? []) {
    if ((knownFields as readonly string[]).includes(fe.field)) {
      setError(fe.field as Path<T>, { type: "server", message: fe.message });
      mapped = true;
    }
  }
  if (!mapped) setError("root.server" as Path<T>, { type: "server", message: error.message });
  return true;
}
