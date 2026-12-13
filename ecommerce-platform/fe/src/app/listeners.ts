import { createListenerMiddleware, isAnyOf, isRejectedWithValue } from "@reduxjs/toolkit";
import { api } from "@/lib/api";
import { STORAGE_KEYS, writeStorage } from "@/lib/storage";
import type { ApiError } from "@/types/api";
import { sessionExpired } from "@/features/auth/authSlice";
import { cartCleared, lineAdded, lineRemoved, quantitySet } from "@/features/cart/cartSlice";
import { themeToggled, toast } from "@/features/ui/uiSlice";
import type { AppDispatch, RootState } from "@/app/store";

/**
 * Listener middleware: "when action X happens, run side effect Y".
 * Keeps reducers pure and components free of cross-cutting concerns.
 */
export const listenerMiddleware = createListenerMiddleware();
const startListening = listenerMiddleware.startListening.withTypes<RootState, AppDispatch>();

// 1) Persist the cart whenever it changes.
startListening({
  matcher: isAnyOf(lineAdded, quantitySet, lineRemoved, cartCleared),
  effect: (_, { getState }) => writeStorage(STORAGE_KEYS.cart, getState().cart.lines),
});

// 2) Apply and persist the theme.
startListening({
  actionCreator: themeToggled,
  effect: (_, { getState }) => {
    const { theme } = getState().ui;
    document.documentElement.dataset.theme = theme;
    writeStorage(STORAGE_KEYS.theme, theme);
  },
});

// 3) Tell the user when the session ends unexpectedly, and drop private cached data.
startListening({
  actionCreator: sessionExpired,
  effect: async (_, { dispatch, delay }) => {
    dispatch(toast.error("Your session expired. Please sign in again."));
    // Wait a tick so the request that triggered this resolves with its real 401
    // instead of being aborted by the reset.
    await delay(0);
    dispatch(api.util.resetApiState());
  },
});

const FORM_HANDLED = new Set(["login", "register"]);

// 4) One global error toast for failed MUTATIONS. Queries render inline error states,
//    and 422 validation errors are shown next to the form fields instead.
startListening({
  matcher: isRejectedWithValue,
  effect: (action, { dispatch }) => {
    const meta = action.meta as { arg?: { type?: string; endpointName?: string } } | undefined;
    if (meta?.arg?.type !== "mutation") return;
    // Auth forms render their own inline errors.
    if (meta.arg.endpointName && FORM_HANDLED.has(meta.arg.endpointName)) return;
    const error = action.payload as ApiError | undefined;
    if (!error || error.status === 422 || error.status === 401) return;
    dispatch(toast.error(error.message));
  },
});
