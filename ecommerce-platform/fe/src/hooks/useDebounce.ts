import { useEffect, useState } from "react";

/**
 * Returns `value` only after it stopped changing for `delay` ms.
 * Used for search-as-you-type so we send one request, not one per keystroke.
 */
export function useDebounce<T>(value: T, delay = 350): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const id = setTimeout(() => setDebounced(value), delay);
    return () => clearTimeout(id); // cleanup cancels the previous timer
  }, [value, delay]);
  return debounced;
}
