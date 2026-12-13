import { createSlice, nanoid, type PayloadAction } from "@reduxjs/toolkit";
import { z } from "zod";
import type { RootState } from "@/app/store";
import { readStorage, STORAGE_KEYS } from "@/lib/storage";

export type Theme = "light" | "dark";
export type ToastKind = "success" | "error" | "info";
export interface Toast {
  id: string;
  kind: ToastKind;
  message: string;
}

interface UiState {
  theme: Theme;
  toasts: Toast[];
}

function initialTheme(): Theme {
  const saved = readStorage(STORAGE_KEYS.theme, z.enum(["light", "dark"]));
  if (saved) return saved;
  return typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: dark)").matches
    ? "dark"
    : "light";
}

const uiSlice = createSlice({
  name: "ui",
  initialState: (): UiState => ({ theme: initialTheme(), toasts: [] }),
  reducers: {
    themeToggled(state) {
      state.theme = state.theme === "dark" ? "light" : "dark";
    },
    toastAdded: {
      // `prepare` creates the random id, keeping the reducer itself pure.
      reducer(state, action: PayloadAction<Toast>) {
        state.toasts.push(action.payload);
        if (state.toasts.length > 4) state.toasts.shift();
      },
      prepare(kind: ToastKind, message: string) {
        return { payload: { id: nanoid(), kind, message } };
      },
    },
    toastDismissed(state, action: PayloadAction<string>) {
      state.toasts = state.toasts.filter((t) => t.id !== action.payload);
    },
  },
});

export const { themeToggled, toastAdded, toastDismissed } = uiSlice.actions;
export default uiSlice.reducer;

export const selectTheme = (s: RootState) => s.ui.theme;
export const selectToasts = (s: RootState) => s.ui.toasts;

/** Convenience creators: `dispatch(toast.success("Saved"))`. */
export const toast = {
  success: (m: string) => toastAdded("success", m),
  error: (m: string) => toastAdded("error", m),
  info: (m: string) => toastAdded("info", m),
};
