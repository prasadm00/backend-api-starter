import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import type { Product } from "@/types/api";

export const API = "http://localhost/api/v1";

export const makeProduct = (overrides: Partial<Product> = {}): Product => ({
  id: "11111111-1111-4111-8111-111111111111",
  name: "USB Keyboard",
  description: "Mechanical keyboard",
  price: 25.99,
  currency: "USD",
  status: "ACTIVE",
  stock: 5,
  createdAt: "2024-01-01T00:00:00.000Z",
  updatedAt: "2024-01-01T00:00:00.000Z",
  ...overrides,
});

/** Default handlers; individual tests override with `server.use(...)`. */
export const handlers = [
  http.post(`${API}/auth/refresh`, () =>
    HttpResponse.json(
      { code: "UNAUTHORIZED", message: "Refresh cookie required" },
      { status: 401 },
    ),
  ),
  http.get(`${API}/products`, () =>
    HttpResponse.json({
      status: "success",
      data: [makeProduct()],
      pagination: { total: 1, page: 1, limit: 12, totalPages: 1 },
    }),
  ),
];

export const server = setupServer(...handlers);
