import { useSyncExternalStore } from "react";

/**
 * `useSyncExternalStore` is the React-approved way to subscribe to a value that lives
 * outside React (here: the browser's online/offline flag).
 */
function subscribe(callback: () => void) {
  window.addEventListener("online", callback);
  window.addEventListener("offline", callback);
  return () => {
    window.removeEventListener("online", callback);
    window.removeEventListener("offline", callback);
  };
}

export function useOnlineStatus(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => navigator.onLine,
    () => true, // server snapshot
  );
}
