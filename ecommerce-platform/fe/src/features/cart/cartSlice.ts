import { createSelector, createSlice, type PayloadAction } from "@reduxjs/toolkit";
import { z } from "zod";
import type { AppThunk, RootState } from "@/app/store";
import { CURRENCIES, type Currency, type Product } from "@/types/api";
import { clamp, fromMinor, toMinor } from "@/lib/format";
import { readStorage, STORAGE_KEYS } from "@/lib/storage";
import { toast } from "@/features/ui/uiSlice";

/**
 * The cart is client state (the API has no cart endpoint). Each line keeps a snapshot
 * of the product so the cart renders offline. The server stays the source of truth:
 * prices and stock are re-checked when the order is created.
 */
export interface CartLine {
  productId: string;
  name: string;
  price: number;
  currency: Currency;
  /** Stock when last seen; caps the quantity stepper. */
  stock: number;
  quantity: number;
}

const persistedSchema = z.record(
  z.string(),
  z.object({
    productId: z.string(),
    name: z.string(),
    price: z.number(),
    currency: z.enum(CURRENCIES),
    stock: z.number(),
    quantity: z.number().int().positive(),
  }),
);

export const MAX_LINE_QTY = 20;

export interface CartState {
  /** Keyed by productId ("normalised"): O(1) lookups and no duplicate lines. */
  lines: Record<string, CartLine>;
}

const maxFor = (stock: number) => Math.max(1, Math.min(stock, MAX_LINE_QTY));

const cartSlice = createSlice({
  name: "cart",
  // Lazy initial state: read localStorage once, validated so bad data can't crash the app.
  initialState: (): CartState => ({ lines: readStorage(STORAGE_KEYS.cart, persistedSchema) ?? {} }),
  reducers: {
    // Immer lets reducers "mutate" the draft; it produces an immutable update for us.
    lineAdded(
      state,
      action: PayloadAction<{ line: Omit<CartLine, "quantity">; quantity: number }>,
    ) {
      const { line, quantity } = action.payload;
      const existing = state.lines[line.productId];
      if (existing) {
        Object.assign(existing, line); // refresh snapshot (price/stock may have changed)
        existing.quantity = clamp(existing.quantity + quantity, 1, maxFor(line.stock));
      } else {
        state.lines[line.productId] = { ...line, quantity: clamp(quantity, 1, maxFor(line.stock)) };
      }
    },
    quantitySet(state, action: PayloadAction<{ productId: string; quantity: number }>) {
      const line = state.lines[action.payload.productId];
      if (line) line.quantity = clamp(action.payload.quantity, 1, maxFor(line.stock));
    },
    lineRemoved(state, action: PayloadAction<string>) {
      delete state.lines[action.payload];
    },
    cartCleared(state) {
      state.lines = {};
    },
  },
});

export const { lineAdded, quantitySet, lineRemoved, cartCleared } = cartSlice.actions;
export default cartSlice.reducer;

/**
 * A thunk is an action creator that can read state and dispatch several actions.
 * The business rule lives here rather than in a component: one cart holds one
 * currency, because the API rejects mixed-currency orders.
 */
export const addToCart =
  (product: Product, quantity = 1): AppThunk<boolean> =>
  (dispatch, getState) => {
    if (product.status !== "ACTIVE" || product.stock < 1) {
      dispatch(toast.error("This product is not available."));
      return false;
    }
    const currency = selectCartCurrency(getState());
    if (currency && currency !== product.currency) {
      dispatch(
        toast.error(
          `Your cart is in ${currency}. Check out or clear it before adding ${product.currency} items.`,
        ),
      );
      return false;
    }
    dispatch(
      lineAdded({
        line: {
          productId: product.id,
          name: product.name,
          price: product.price,
          currency: product.currency,
          stock: product.stock,
        },
        quantity,
      }),
    );
    dispatch(toast.success(`Added "${product.name}" to your cart`));
    return true;
  };

// ---- Selectors: createSelector memoises, so derived data is recomputed only when inputs change.
const selectLinesMap = (s: RootState) => s.cart.lines;
export const selectCartLines = createSelector(selectLinesMap, (m) => Object.values(m));
export const selectCartCount = createSelector(selectCartLines, (lines) =>
  lines.reduce((n, l) => n + l.quantity, 0),
);
export const selectCartCurrency = createSelector(
  selectCartLines,
  (lines): Currency | null => lines[0]?.currency ?? null,
);
export const selectCartSubtotal = createSelector(selectCartLines, (lines) =>
  fromMinor(lines.reduce((sum, l) => sum + toMinor(l.price) * l.quantity, 0)),
);
export const selectCartQuantityFor = (productId: string) => (s: RootState) =>
  s.cart.lines[productId]?.quantity ?? 0;
