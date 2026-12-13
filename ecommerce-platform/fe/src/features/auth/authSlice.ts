import {
  createAsyncThunk,
  createSelector,
  createSlice,
  type PayloadAction,
} from "@reduxjs/toolkit";
import { env } from "@/config/env";
import { refreshAccessToken } from "@/lib/refresh";
import type { Role, User } from "@/types/api";
import type { RootState } from "@/app/store";

/**
 * Auth state.
 *
 * Security model: the short-lived ACCESS token lives only in memory (this slice), so
 * an XSS payload can't lift it from localStorage. The long-lived REFRESH token is an
 * HttpOnly cookie JavaScript can't read at all. On page load `bootstrapSession` uses
 * that cookie to silently obtain a fresh access token.
 */
export type AuthStatus =
  | "idle" // app just loaded, nothing attempted yet
  | "loading" // restoring a session
  | "authenticated"
  | "unauthenticated";

interface AuthState {
  accessToken: string | null;
  user: User | null;
  status: AuthStatus;
}

const initialState: AuthState = { accessToken: null, user: null, status: "idle" };

/**
 * Restore the session on app start: refresh cookie -> access token -> current user.
 * `condition` makes it run at most once (StrictMode runs effects twice in development).
 */
export const bootstrapSession = createAsyncThunk<
  { accessToken: string; user: User } | null,
  void,
  { state: RootState }
>(
  "auth/bootstrapSession",
  async () => {
    const accessToken = await refreshAccessToken();
    if (!accessToken) return null;

    const res = await fetch(`${env.apiBaseUrl}/users/me`, {
      headers: { authorization: `Bearer ${accessToken}` },
      credentials: "include",
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { data: { id: string; email: string; roles: Role[] } };
    const { id, email, roles } = body.data;
    return { accessToken, user: { id, email, roles } };
  },
  { condition: (_, { getState }) => getState().auth.status === "idle" },
);

const signedOut = (state: AuthState) => {
  state.accessToken = null;
  state.user = null;
  state.status = "unauthenticated";
};

const authSlice = createSlice({
  name: "auth",
  initialState,
  reducers: {
    credentialsSet(state, action: PayloadAction<{ accessToken: string; user: User }>) {
      state.accessToken = action.payload.accessToken;
      state.user = action.payload.user;
      state.status = "authenticated";
    },
    tokenRefreshed(state, action: PayloadAction<string>) {
      state.accessToken = action.payload;
    },
    /** A refresh failed mid-session. A listener reacts to this with a toast. */
    sessionExpired: signedOut,
    loggedOut: signedOut,
  },
  extraReducers: (builder) => {
    builder
      .addCase(bootstrapSession.pending, (state) => {
        state.status = "loading";
      })
      .addCase(bootstrapSession.fulfilled, (state, { payload }) => {
        if (!payload) return signedOut(state);
        state.accessToken = payload.accessToken;
        state.user = payload.user;
        state.status = "authenticated";
      })
      .addCase(bootstrapSession.rejected, signedOut);
  },
});

export const { credentialsSet, tokenRefreshed, sessionExpired, loggedOut } = authSlice.actions;
export default authSlice.reducer;

// Selectors live next to the slice so components never depend on the state shape.
export const selectAuthStatus = (s: RootState) => s.auth.status;
export const selectUser = (s: RootState) => s.auth.user;
export const selectIsAuthenticated = (s: RootState) => s.auth.status === "authenticated";
export const selectIsAdmin = createSelector(selectUser, (u) => !!u?.roles.includes("ADMIN"));
