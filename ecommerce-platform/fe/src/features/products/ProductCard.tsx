import { memo } from "react";
import { Link } from "react-router-dom";
import { useAppDispatch } from "@/app/hooks";
import { formatMoney } from "@/lib/format";
import type { Product } from "@/types/api";
import { addToCart } from "@/features/cart/cartSlice";
import { usePrefetch } from "./productsApi";
import { ProductImage } from "./ProductImage";

/**
 * Memoised list item: the grid re-renders on every fetch, but a card only re-renders
 * when its own `product` object changes (RTK Query keeps unchanged objects identical).
 */
export const ProductCard = memo(function ProductCard({ product }: { product: Product }) {
  const dispatch = useAppDispatch();
  // Prefetch the detail query on hover/focus so the next page opens instantly.
  const prefetch = usePrefetch("getProduct");
  const soldOut = product.stock < 1;

  return (
    <article className="card product-card">
      <Link
        to={`/products/${product.id}`}
        className="product-card-link"
        onMouseEnter={() => prefetch(product.id, { ifOlderThan: 30 })}
        onFocus={() => prefetch(product.id, { ifOlderThan: 30 })}
      >
        <ProductImage name={product.name} />
        <h3 className="product-name">{product.name}</h3>
      </Link>
      <p className="product-desc">{product.description || "No description yet."}</p>
      <div className="product-meta">
        <strong className="price">{formatMoney(product.price, product.currency)}</strong>
        <span className={`stock ${soldOut ? "out" : product.stock <= 5 ? "low" : ""}`}>
          {soldOut ? "Sold out" : product.stock <= 5 ? `Only ${product.stock} left` : "In stock"}
        </span>
      </div>
      <button
        className="btn btn-primary btn-md btn-block"
        disabled={soldOut}
        onClick={() => dispatch(addToCart(product))}
      >
        {soldOut ? "Sold out" : "Add to cart"}
      </button>
    </article>
  );
});

export function ProductCardSkeleton() {
  return (
    <div className="card product-card" aria-hidden="true">
      <span className="skeleton" style={{ height: 160 }} />
      <span className="skeleton" style={{ height: 18, width: "70%" }} />
      <span className="skeleton" style={{ height: 14 }} />
      <span className="skeleton" style={{ height: 36 }} />
    </div>
  );
}
