import { describe, expect, it } from "vitest";
import { createAppStore } from "@/app/store";
import { makeProduct } from "@/test/server";
import reducer, {
  addToCart,
  lineAdded,
  quantitySet,
  selectCartCount,
  selectCartSubtotal,
  type CartState,
} from "./cartSlice";

const line = { productId: "p1", name: "A", price: 0.1, currency: "USD" as const, stock: 3 };

describe("cart reducer", () => {
  it("merges repeated adds and caps quantity at stock", () => {
    let state: CartState = { lines: {} };
    state = reducer(state, lineAdded({ line, quantity: 2 }));
    state = reducer(state, lineAdded({ line, quantity: 5 }));
    expect(state.lines.p1?.quantity).toBe(3);
  });

  it("clamps quantitySet into 1..stock", () => {
    let state = reducer({ lines: {} }, lineAdded({ line, quantity: 1 }));
    state = reducer(state, quantitySet({ productId: "p1", quantity: 0 }));
    expect(state.lines.p1?.quantity).toBe(1);
    state = reducer(state, quantitySet({ productId: "p1", quantity: 99 }));
    expect(state.lines.p1?.quantity).toBe(3);
  });
});

describe("cart selectors and thunk", () => {
  it("sums in integer cents (0.1 * 3 = 0.30, not 0.30000000000000004)", () => {
    const store = createAppStore();
    store.dispatch(lineAdded({ line, quantity: 3 }));
    expect(selectCartSubtotal(store.getState())).toBe(0.3);
    expect(selectCartCount(store.getState())).toBe(3);
  });

  it("rejects mixing currencies", () => {
    const store = createAppStore();
    expect(store.dispatch(addToCart(makeProduct({ id: "a", currency: "USD" })))).toBe(true);
    expect(store.dispatch(addToCart(makeProduct({ id: "b", currency: "EUR" })))).toBe(false);
    expect(Object.keys(store.getState().cart.lines)).toEqual(["a"]);
  });

  it("persists the cart to localStorage via the listener middleware", () => {
    const store = createAppStore();
    store.dispatch(lineAdded({ line, quantity: 1 }));
    expect(JSON.parse(localStorage.getItem("shopwave.cart.v1")!)).toHaveProperty("p1");
  });
});
