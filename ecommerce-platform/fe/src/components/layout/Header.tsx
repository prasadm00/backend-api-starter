import { Link, NavLink, useNavigate } from "react-router-dom";
import { useAppDispatch, useAppSelector } from "@/app/hooks";
import { env } from "@/config/env";
import { selectIsAdmin, selectUser } from "@/features/auth/authSlice";
import { useLogoutMutation } from "@/features/auth/authApi";
import { selectCartCount } from "@/features/cart/cartSlice";
import { selectTheme, themeToggled, toast } from "@/features/ui/uiSlice";

const navClass = ({ isActive }: { isActive: boolean }) => `nav-link ${isActive ? "active" : ""}`;

export function Header() {
  const user = useAppSelector(selectUser);
  const isAdmin = useAppSelector(selectIsAdmin);
  const cartCount = useAppSelector(selectCartCount);
  const theme = useAppSelector(selectTheme);
  const dispatch = useAppDispatch();
  const navigate = useNavigate();
  const [logout, { isLoading: loggingOut }] = useLogoutMutation();

  const onLogout = async () => {
    await logout()
      .unwrap()
      .catch(() => undefined); // logout always clears locally
    dispatch(toast.info("You are signed out."));
    navigate("/");
  };

  return (
    <header className="header">
      <div className="container header-inner">
        <Link to="/" className="brand">
          <img src="/favicon.svg" alt="" width={28} height={28} />
          {env.appName}
        </Link>

        <nav className="nav" aria-label="Main">
          <NavLink to="/" end className={navClass}>
            Shop
          </NavLink>
          {user && (
            <NavLink to="/orders" className={navClass}>
              Orders
            </NavLink>
          )}
          {isAdmin && (
            <NavLink to="/admin/products" className={navClass}>
              Admin
            </NavLink>
          )}
        </nav>

        <div className="header-actions">
          <button
            className="icon-btn"
            onClick={() => dispatch(themeToggled())}
            aria-label={`Switch to ${theme === "dark" ? "light" : "dark"} theme`}
            title="Toggle theme"
          >
            {theme === "dark" ? "☀️" : "🌙"}
          </button>

          <NavLink to="/cart" className="cart-link" aria-label={`Cart, ${cartCount} items`}>
            🛒
            {cartCount > 0 && <span className="cart-count">{cartCount}</span>}
          </NavLink>

          {user ? (
            <>
              <NavLink to="/account" className={navClass} title={user.email}>
                {user.email.split("@")[0]}
              </NavLink>
              <button className="btn btn-ghost btn-sm" onClick={onLogout} disabled={loggingOut}>
                Sign out
              </button>
            </>
          ) : (
            <>
              <NavLink to="/login" className={navClass}>
                Sign in
              </NavLink>
              <Link to="/register" className="btn btn-primary btn-sm">
                Create account
              </Link>
            </>
          )}
        </div>
      </div>
    </header>
  );
}
