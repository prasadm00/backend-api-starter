import { useEffect } from "react";
import { useAppDispatch } from "@/app/hooks";
import { api } from "@/lib/api";
import { STORAGE_KEYS } from "@/lib/storage";
import { loggedOut } from "@/features/auth/authSlice";

/**
 * The `storage` event fires in OTHER tabs when localStorage changes.
 * Logging out in one tab logs out every tab.
 */
export function useCrossTabSync() {
  const dispatch = useAppDispatch();
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === STORAGE_KEYS.logoutSignal) {
        dispatch(loggedOut());
        dispatch(api.util.resetApiState());
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [dispatch]);
}
