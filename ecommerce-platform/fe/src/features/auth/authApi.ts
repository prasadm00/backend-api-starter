import { api } from "@/lib/api";
import type { User } from "@/types/api";
import { STORAGE_KEYS } from "@/lib/storage";
import { credentialsSet, loggedOut } from "./authSlice";

export interface Credentials {
  email: string;
  password: string;
}

interface LoginResponse {
  message: string;
  data: { accessToken: string; user: User };
}

export const authApi = api.injectEndpoints({
  endpoints: (build) => ({
    login: build.mutation<LoginResponse["data"], Credentials>({
      query: (body) => ({ url: "/auth/login", method: "POST", body }),
      transformResponse: (res: LoginResponse) => res.data,
      // Lifecycle hook: once the request succeeds, store the credentials.
      async onQueryStarted(_, { dispatch, queryFulfilled }) {
        try {
          const { data } = await queryFulfilled;
          dispatch(credentialsSet(data));
        } catch {
          /* surfaced by the form */
        }
      },
    }),

    register: build.mutation<User, Credentials>({
      query: (body) => ({ url: "/auth/register", method: "POST", body }),
      transformResponse: (res: { user: User }) => res.user,
    }),

    /**
     * Starts Google sign-in. The response sets a short-lived signed cookie (state, nonce,
     * PKCE verifier) and returns Google's consent URL. Modeled as a mutation because it
     * has a side effect and must never be served from cache.
     */
    startGoogleLogin: build.mutation<string, void>({
      query: () => ({ url: "/auth/google", method: "GET" }),
      transformResponse: (res: { url: string }) => res.url,
    }),

    /** Same, but links Google to the signed-in account (needs the Bearer token). */
    startGoogleLink: build.mutation<string, void>({
      query: () => ({ url: "/auth/google/link", method: "GET" }),
      transformResponse: (res: { url: string }) => res.url,
    }),

    logout: build.mutation<void, void>({
      query: () => ({ url: "/auth/logout", method: "POST" }),
      async onQueryStarted(_, { dispatch, queryFulfilled }) {
        // Even if the network call fails the user wants out: always clear locally.
        try {
          await queryFulfilled;
        } catch {
          /* ignore */
        } finally {
          dispatch(loggedOut());
          dispatch(api.util.resetApiState()); // drop cached private data (orders...)
          try {
            // Other tabs listen for this `storage` event and log out too.
            localStorage.setItem(STORAGE_KEYS.logoutSignal, String(Date.now()));
          } catch {
            /* ignore */
          }
        }
      },
    }),
  }),
});

export const {
  useLoginMutation,
  useRegisterMutation,
  useLogoutMutation,
  useStartGoogleLoginMutation,
  useStartGoogleLinkMutation,
} = authApi;
