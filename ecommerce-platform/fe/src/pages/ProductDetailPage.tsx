import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { useAppDispatch, useAppSelector } from "@/app/hooks";
import { useDocumentTitle } from "@/hooks/useDocumentTitle";
import { formatMoney } from "@/lib/format";
import { Button } from "@/components/ui/Button";
import { QuantityStepper } from "@/components/ui/QuantityStepper";
import { ErrorState, Skeleton } from "@/components/ui/States";
import { StatusBadge } from "@/components/ui/StatusBadge";
import { useGetProductQuery } from "@/features/products/productsApi";
import { ProductImage } from "@/features/products/ProductImage";
import { addToCart, MAX_LINE_QTY, selectCartQuantityFor } from "@/features/cart/cartSlice";

export default function ProductDetailPage() {
  const { id = "" } = useParams();
  const navigate = useNavigate();
  const dispatch = useAppDispatch();
  const { data: product, error, isLoading, refetch } = useGetProductQuery(id);
  const inCart = useAppSelector(selectCartQuantityFor(id));
  const [qty, setQty] = useState(1);
  useDocumentTitle(product?.name);

  if (isLoading)
    return (
      <div className="detail">
        <Skeleton height={320} />
        <div className="stack">
          <Skeleton height={32} width="60%" />
          <Skeleton height={16} />
          <Skeleton height={16} width="80%" />
        </div>
      </div>
    );

  if (error || !product)
    return (
      <ErrorState
        error={error ?? new Error("Product not found")}
        title="Product unavailable"
        onRetry={error && "status" in error && error.status === 404 ? undefined : refetch}
      />
    );

  const maxAddable = Math.max(0, Math.min(product.stock, MAX_LINE_QTY) - inCart);
  const available = product.status === "ACTIVE" && maxAddable > 0;

  return (
    <article className="detail">
      <ProductImage name={product.name} large />
      <div className="stack">
        <nav aria-label="Breadcrumb" className="muted">
          <Link to="/">Shop</Link> / {product.name}
        </nav>
        <h1>{product.name}</h1>
        <p className="price large">{formatMoney(product.price, product.currency)}</p>
        <p>{product.description || "No description provided."}</p>
        <p>
          <StatusBadge status={product.status} />{" "}
          <span className="muted">{product.stock} available</span>
          {inCart > 0 && <span className="muted"> · {inCart} in your cart</span>}
        </p>

        {available ? (
          <div className="row">
            <QuantityStepper
              label="Quantity"
              value={Math.min(qty, maxAddable)}
              max={maxAddable}
              onChange={setQty}
            />
            <Button
              size="lg"
              onClick={() => dispatch(addToCart(product, Math.min(qty, maxAddable)))}
            >
              Add to cart
            </Button>
            {inCart > 0 && (
              <Button variant="secondary" size="lg" onClick={() => navigate("/cart")}>
                Go to cart
              </Button>
            )}
          </div>
        ) : (
          <p className="muted">
            {product.status !== "ACTIVE"
              ? "This product is not for sale right now."
              : inCart > 0
                ? "You already have all available units in your cart."
                : "Sold out."}
          </p>
        )}
      </div>
    </article>
  );
}
