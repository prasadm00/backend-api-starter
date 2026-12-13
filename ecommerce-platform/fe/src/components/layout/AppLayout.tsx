import { Suspense, useEffect } from "react";
import { Outlet, ScrollRestoration } from "react-router-dom";
import { useAppDispatch } from "@/app/hooks";
import { bootstrapSession } from "@/features/auth/authSlice";
import { useCrossTabSync } from "@/hooks/useCrossTabSync";
import { useOnlineStatus } from "@/hooks/useOnlineStatus";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { PageLoader } from "@/components/ui/Spinner";
import { Toaster } from "@/components/ui/Toaster";
import { Header } from "./Header";

export function AppLayout() {
  const dispatch = useAppDispatch();
  const online = useOnlineStatus();
  useCrossTabSync();

  // Restore the session once on startup (the thunk's `condition` dedupes StrictMode's double run).
  useEffect(() => {
    void dispatch(bootstrapSession());
  }, [dispatch]);

  return (
    <>
      <a href="#main" className="skip-link">
        Skip to content
      </a>
      <Header />
      {!online && (
        <div className="offline-banner" role="status">
          You are offline. Some data may be out of date.
        </div>
      )}
      <main id="main" className="container main" tabIndex={-1}>
        {/* Boundary + Suspense per page: a crash or a slow lazy chunk only affects the content area. */}
        <ErrorBoundary>
          <Suspense fallback={<PageLoader />}>
            <Outlet />
          </Suspense>
        </ErrorBoundary>
      </main>
      <footer className="footer">
        <div className="container">
          Demo storefront. Payments run in Stripe test mode; use card 4242 4242 4242 4242.
        </div>
      </footer>
      <Toaster />
      <ScrollRestoration />
    </>
  );
}
