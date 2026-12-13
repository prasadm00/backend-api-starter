import { describe, expect, it, vi } from "vitest";
import { screen } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { API, server } from "@/test/server";
import { renderWithProviders } from "@/test/render";
import { redirectTo } from "@/lib/navigation";
import LoginPage from "@/pages/LoginPage";
import OAuthCallbackPage from "@/pages/OAuthCallbackPage";
import { bootstrapSession } from "./authSlice";
import { GoogleButton } from "./GoogleButton";
import { consumeReturnTo, rememberReturnTo } from "./google";

vi.mock("@/lib/navigation", () => ({ redirectTo: vi.fn() }));

describe("Google sign-in", () => {
  it("asks the API for the consent URL, remembers the return path and leaves the SPA", async () => {
    server.use(
      http.get(`${API}/auth/google`, () =>
        HttpResponse.json({ url: "https://accounts.google.com/o/oauth2/v2/auth?x=1" }),
      ),
    );
    const { user } = renderWithProviders(<GoogleButton returnTo="/cart" />);
    await user.click(screen.getByRole("button", { name: /continue with google/i }));

    await vi.waitFor(() =>
      expect(redirectTo).toHaveBeenCalledWith("https://accounts.google.com/o/oauth2/v2/auth?x=1"),
    );
    expect(sessionStorage.getItem("shopwave.oauth.returnTo")).toBe("/cart");
  });

  it("shows a friendly message for the error code the backend redirects with", async () => {
    renderWithProviders(<LoginPage />, { path: "/login", route: "/login?oauth_error=CONFLICT" });
    expect(await screen.findByRole("alert")).toHaveTextContent(/already has a password account/i);
  });

  it("callback page restores the session from the cookie and returns to the saved page", async () => {
    server.use(
      http.post(`${API}/auth/refresh`, () =>
        HttpResponse.json({ data: { accessToken: "g-token" } }),
      ),
      http.get(`${API}/users/me`, () =>
        HttpResponse.json({ data: { id: "u1", email: "g@example.com", roles: ["USER"] } }),
      ),
    );
    rememberReturnTo("/orders");
    const { store } = renderWithProviders(<OAuthCallbackPage />, {
      path: "/oauth/google",
      route: "/oauth/google?result=success",
      routes: [{ path: "/orders", element: <h1>Orders page</h1> }],
    });
    void store.dispatch(bootstrapSession()); // normally dispatched by AppLayout

    expect(await screen.findByRole("heading", { name: "Orders page" })).toBeInTheDocument();
    expect(store.getState().auth.user?.email).toBe("g@example.com");
  });

  it("refuses to return to another site", () => {
    rememberReturnTo("//evil.example.com");
    expect(consumeReturnTo()).toBe("/");
  });
});
