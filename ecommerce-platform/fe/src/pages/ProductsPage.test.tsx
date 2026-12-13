import { describe, expect, it } from "vitest";
import { screen } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { API, makeProduct, server } from "@/test/server";
import { renderWithProviders } from "@/test/render";
import { selectCartCount } from "@/features/cart/cartSlice";
import ProductsPage from "./ProductsPage";

describe("ProductsPage", () => {
  it("loads products and adds one to the cart", async () => {
    const { user, store } = renderWithProviders(<ProductsPage />);
    expect(await screen.findByRole("heading", { name: "USB Keyboard" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /add to cart/i }));
    expect(selectCartCount(store.getState())).toBe(1);
  });

  it("sends the debounced search term as a query param", async () => {
    const seen: string[] = [];
    server.use(
      http.get(`${API}/products`, ({ request }) => {
        const q = new URL(request.url).searchParams.get("search");
        if (q) seen.push(q);
        return HttpResponse.json({
          status: "success",
          data: q ? [makeProduct({ id: "k", name: "Keyboard Pro" })] : [makeProduct()],
          pagination: { total: 1, page: 1, limit: 12, totalPages: 1 },
        });
      }),
    );
    const { user } = renderWithProviders(<ProductsPage />);
    await user.type(screen.getByLabelText("Search products"), "key");

    expect(await screen.findByRole("heading", { name: "Keyboard Pro" })).toBeInTheDocument();
    expect(seen).toEqual(["key"]); // one request, not one per keystroke
  });

  it("shows an error state with retry when the API fails", async () => {
    server.use(
      http.get(`${API}/products`, () =>
        HttpResponse.json({ code: "BAD_REQUEST", message: "Bad filter" }, { status: 400 }),
      ),
    );
    renderWithProviders(<ProductsPage />);
    expect(await screen.findByText("Bad filter")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /try again/i })).toBeInTheDocument();
  });
});
