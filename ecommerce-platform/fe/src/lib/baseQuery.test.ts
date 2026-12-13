import { describe, expect, it } from "vitest";
import { http, HttpResponse } from "msw";
import { createAppStore } from "@/app/store";
import { API, server } from "@/test/server";
import { ordersApi } from "@/features/orders/ordersApi";

const authed = {
  auth: {
    accessToken: "expired-token",
    user: { id: "u1", email: "a@b.co", roles: ["USER" as const] },
    status: "authenticated" as const,
  },
};

const emptyOrders = {
  status: "success",
  data: [],
  pagination: { total: 0, page: 1, limit: 10, totalPages: 1 },
};

describe("baseQuery re-authentication", () => {
  it("refreshes once for parallel 401s and replays the requests with the new token", async () => {
    let refreshCalls = 0;
    server.use(
      http.post(`${API}/auth/refresh`, () => {
        refreshCalls++;
        return HttpResponse.json({ data: { accessToken: "fresh-token" } });
      }),
      http.get(`${API}/orders`, ({ request }) =>
        request.headers.get("authorization") === "Bearer fresh-token"
          ? HttpResponse.json(emptyOrders)
          : HttpResponse.json({ code: "UNAUTHORIZED", message: "expired" }, { status: 401 }),
      ),
    );

    const store = createAppStore(authed);
    const [a, b] = await Promise.all([
      store.dispatch(ordersApi.endpoints.getOrders.initiate({ page: 1 })),
      store.dispatch(ordersApi.endpoints.getOrders.initiate({ page: 2 })),
    ]);

    expect(a.isSuccess && b.isSuccess).toBe(true);
    expect(refreshCalls).toBe(1); // single-flight: the rotated cookie is used only once
    expect(store.getState().auth.accessToken).toBe("fresh-token");
  });

  it("logs out when the refresh fails", async () => {
    server.use(
      http.get(`${API}/orders`, () =>
        HttpResponse.json({ code: "UNAUTHORIZED", message: "expired" }, { status: 401 }),
      ),
    );
    const store = createAppStore(authed);
    const result = await store.dispatch(ordersApi.endpoints.getOrders.initiate({}));

    expect(result.error).toMatchObject({ status: 401, code: "UNAUTHORIZED" });
    expect(store.getState().auth.status).toBe("unauthenticated");
    expect(store.getState().ui.toasts.at(-1)?.message).toMatch(/session expired/i);
  });

  it("normalises network failures and does not retry mutations", async () => {
    let calls = 0;
    server.use(
      http.post(`${API}/orders`, () => {
        calls++;
        return HttpResponse.error();
      }),
    );
    const store = createAppStore(authed);
    const result = await store.dispatch(
      ordersApi.endpoints.createOrder.initiate({ items: [{ productId: "x", quantity: 1 }] }),
    );
    expect(result.error).toMatchObject({ status: "NETWORK", code: "NETWORK_ERROR" });
    expect(calls).toBe(1);
  });
});
