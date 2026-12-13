import { Navigate, Outlet, useLocation } from "react-router-dom";
import { useAppSelector } from "@/app/hooks";
import { PageLoader } from "@/components/ui/Spinner";
import { selectAuthStatus, selectIsAdmin } from "./authSlice";

/**
 * Route guards. Important: these are UX only. Real authorisation happens on the
 * server; hiding a page in the browser protects nothing by itself.
 */

/** Requires a signed-in user; otherwise redirect to /login and remember where they were going. */
export function RequireAuth() {
  const status = useAppSelector(selectAuthStatus);
  const location = useLocation();
  if (status === "idle" || status === "loading") return <PageLoader />;
  if (status === "unauthenticated")
    return <Navigate to="/login" replace state={{ from: location.pathname + location.search }} />;
  return <Outlet />;
}

/** Requires the ADMIN role (nest inside RequireAuth). */
export function RequireAdmin() {
  const isAdmin = useAppSelector(selectIsAdmin);
  return isAdmin ? <Outlet /> : <Navigate to="/" replace />;
}

/** Login/register pages: a signed-in user is sent away. */
export function GuestOnly() {
  const status = useAppSelector(selectAuthStatus);
  const location = useLocation();
  const from = (location.state as { from?: string } | null)?.from ?? "/";
  if (status === "idle" || status === "loading") return <PageLoader />;
  if (status === "authenticated") return <Navigate to={from} replace />;
  return <Outlet />;
}
