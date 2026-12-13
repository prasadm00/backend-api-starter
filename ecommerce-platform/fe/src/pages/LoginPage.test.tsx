import { describe, expect, it } from "vitest";
import { screen } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { API, server } from "@/test/server";
import { renderWithProviders } from "@/test/render";
import LoginPage from "./LoginPage";

const routes = [{ path: "/orders", element: <h1>Orders page</h1> }];

describe("LoginPage", () => {
  it("shows client-side validation errors without calling the API", async () => {
    const { user } = renderWithProviders(<LoginPage />);
    await user.click(screen.getByRole("button", { name: /sign in/i }));
    expect(await screen.findByText("Email is required")).toBeInTheDocument();
    expect(screen.getByLabelText("Email")).toHaveAttribute("aria-invalid", "true");
  });

  it("shows a generic message on 401", async () => {
    server.use(
      http.post(`${API}/auth/login`, () =>
        HttpResponse.json(
          { code: "UNAUTHORIZED", message: "Invalid credentials" },
          { status: 401 },
        ),
      ),
    );
    const { user } = renderWithProviders(<LoginPage />);
    await user.type(screen.getByLabelText("Email"), "a@b.co");
    await user.type(screen.getByLabelText("Password"), "wrong-password");
    await user.click(screen.getByRole("button", { name: /sign in/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Incorrect email or password.");
  });

  it("stores credentials and redirects back to where the user came from", async () => {
    server.use(
      http.post(`${API}/auth/login`, () =>
        HttpResponse.json({
          message: "Login successful",
          data: { accessToken: "tok", user: { id: "u1", email: "a@b.co", roles: ["USER"] } },
        }),
      ),
    );
    const { user, store } = renderWithProviders(<LoginPage />, {
      routes,
      route: { pathname: "/", state: { from: "/orders" } },
    });

    await user.type(screen.getByLabelText("Email"), "a@b.co");
    await user.type(screen.getByLabelText("Password"), "correct-password");
    await user.click(screen.getByRole("button", { name: /sign in/i }));

    expect(await screen.findByRole("heading", { name: "Orders page" })).toBeInTheDocument();
    expect(store.getState().auth).toMatchObject({ status: "authenticated", accessToken: "tok" });
  });
});
