import { Link, useNavigate } from "react-router-dom";
import { useAppDispatch, useAppSelector } from "@/app/hooks";
import { useDocumentTitle } from "@/hooks/useDocumentTitle";
import { formatMoney } from "@/lib/format";
import { Button } from "@/components/ui/Button";
import { EmptyState } from "@/components/ui/States";
import { selectIsAuthenticated } from "@/features/auth/authSlice";
import {
  cartCleared,
  selectCartCount,
  selectCartCurrency,
  selectCartLines,
  selectCartSubtotal,
} from "@/features/cart/cartSlice";
import { CartLineRow } from "@/features/cart/CartLineRow";
import { useCreateOrderMutation } from "@/features/orders/ordersApi";
import { toast } from "@/features/ui/uiSlice";

export default function CartPage() {
  useDocumentTitle("Cart");
  const dispatch = useAppDispatch();
  const navigate = useNavigate();
  const lines = useAppSelector(selectCartLines);
  const count = useAppSelector(selectCartCount);
  const subtotal = useAppSelector(selectCartSubtotal);
  const currency = useAppSelector(selectCartCurrency) ?? "USD";
  const isAuthenticated = useAppSelector(selectIsAuthenticated);
  const [createOrder, { isLoading }] = useCreateOrderMutation();

  const placeOrder = async () => {
    if (!isAuthenticated) {
      navigate("/login", { state: { from: "/cart" } });
      return;
    }
    try {
      // unwrap() turns the result into a normal promise that throws on error.
      const order = await createOrder({
        items: lines.map((l) => ({ productId: l.productId, quantity: l.quantity })),
      }).unwrap();
      dispatch(cartCleared());
      dispatch(toast.success("Order placed. Stock is reserved while you pay."));
      navigate(`/orders/${order.id}`);
    } catch {
      // The global listener already showed a toast (e.g. 409 "Insufficient stock").
    }
  };

  if (lines.length === 0)
    return (
      <EmptyState
        title="Your cart is empty"
        description="Find something you like in the shop."
        action={
          <Link to="/" className="btn btn-primary btn-md">
            Start shopping
          </Link>
        }
      />
    );

  return (
    <section className="cart-layout">
      <div>
        <div className="page-header">
          <h1>Cart</h1>
          <Button variant="ghost" onClick={() => dispatch(cartCleared())}>
            Clear cart
          </Button>
        </div>
        <ul className="cart-lines">
          {lines.map((line) => (
            <CartLineRow key={line.productId} line={line} />
          ))}
        </ul>
      </div>

      <aside className="card summary" aria-label="Order summary">
        <h2>Summary</h2>
        <dl>
          <div>
            <dt>Items</dt>
            <dd>{count}</dd>
          </div>
          <div>
            <dt>Subtotal</dt>
            <dd>{formatMoney(subtotal, currency)}</dd>
          </div>
        </dl>
        <p className="muted small">
          Final prices are confirmed by the server when the order is placed. Stock is held for a
          limited time while you pay.
        </p>
        <Button size="lg" className="btn-block" loading={isLoading} onClick={placeOrder}>
          {isAuthenticated ? "Place order" : "Sign in to place order"}
        </Button>
      </aside>
    </section>
  );
}
