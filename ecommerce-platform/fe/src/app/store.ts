import { combineReducers, configureStore, type Action, type ThunkAction } from "@reduxjs/toolkit";
import { setupListeners } from "@reduxjs/toolkit/query";
import { api } from "@/lib/api";
import authReducer from "@/features/auth/authSlice";
import cartReducer from "@/features/cart/cartSlice";
import uiReducer from "@/features/ui/uiSlice";
import { listenerMiddleware } from "@/app/listeners";

const rootReducer = combineReducers({
  [api.reducerPath]: api.reducer, // SERVER state: cached API data (RTK Query)
  auth: authReducer, // CLIENT state: who am I
  cart: cartReducer, // CLIENT state: persisted cart
  ui: uiReducer, // CLIENT state: theme + toasts
});

export type RootState = ReturnType<typeof rootReducer>;

/** A factory (not only a singleton) so tests can build isolated stores with preloaded state. */
export function createAppStore(preloadedState?: Partial<RootState>) {
  const store = configureStore({
    reducer: rootReducer,
    preloadedState,
    middleware: (getDefault) =>
      getDefault().prepend(listenerMiddleware.middleware).concat(api.middleware),
    devTools: import.meta.env.DEV, // Redux DevTools only in development
  });
  setupListeners(store.dispatch); // enables refetchOnFocus / refetchOnReconnect
  return store;
}

export const store = createAppStore();

export type AppStore = ReturnType<typeof createAppStore>;
export type AppDispatch = AppStore["dispatch"];
export type AppThunk<R = void> = ThunkAction<R, RootState, unknown, Action>;
