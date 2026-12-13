import { useEffect } from "react";
import { Link } from "react-router-dom";
import { useAppDispatch } from "@/app/hooks";
import { formatMoney, fromMinor, toMinor } from "@/lib/format";
import { QuantityStepper } from "@/components/ui/QuantityStepper";
import { useGetProductQuery } from "@/features/products/productsApi";
import { lineAdded, lineRemoved, MAX_LINE_QTY, quantitySet, type CartLine } from "./cartSlice";

/**
 * One cart line. It subscribes to the LIVE product so a price change or a sell-out
 * since the item was added is visible before checkout. RTK Query dedupes: several
 * components asking for the same product share one request and one cache entry.
 */
export function CartLineRow({ line }: { line: CartLine }) {
  const dispatch = useAppDispatch();
  const { data: live, isError } = useGetProductQuery(line.productId);

  // Keep the stored snapshot in sync with the server (price/stock/name).
  useEffect(() => {
    if (!live) return;
    if (live.price !== line.price || live.stock !== line.stock || live.name !== line.name) {
      dispatch(
        lineAdded({
          line: {
            productId: live.id,
            name: live.name,
            price: live.price,
            currency: live.currency,
            stock: live.stock,
          },
          quantity: 0,
        }),
      );
    }
  }, [live, line.price, line.stock, line.name, dispatch]);

  const unavailable = isError || (live && (live.status !== "ACTIVE" || live.stock < 1));
  const overStock = live && line.quantity > live.stock;

  return (
    <li className="cart-line">
      <div className="cart-line-info">
        <Link to={`/products/${line.productId}`}>{line.name}</Link>
        <span className="muted">{formatMoney(line.price, line.currency)} each</span>
        {unavailable && <span className="field-error">No longer available, please remove it.</span>}
        {!unavailable && overStock && (
          <span className="field-error">Only {live.stock} left. Quantity will be capped.</span>
        )}
      </div>
      <QuantityStepper
        label={`Quantity for ${line.name}`}
        value={line.quantity}
        max={Math.max(1, Math.min(line.stock, MAX_LINE_QTY))}
        onChange={(q) => dispatch(quantitySet({ productId: line.productId, quantity: q }))}
      />
      <strong className="cart-line-total">
        {formatMoney(fromMinor(toMinor(line.price) * line.quantity), line.currency)}
      </strong>
      <button
        className="icon-btn"
        aria-label={`Remove ${line.name} from cart`}
        onClick={() => dispatch(lineRemoved(line.productId))}
      >
        🗑
      </button>
    </li>
  );
}
