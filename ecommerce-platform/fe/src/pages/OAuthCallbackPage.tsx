import { useEffect, useRef } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useAppDispatch, useAppSelector } from "@/app/hooks";
import { useDocumentTitle } from "@/hooks/useDocumentTitle";
import { Spinner } from "@/components/ui/Spinner";
import { selectAuthStatus, selectUser } from "@/features/auth/authSlice";
import { consumeReturnTo } from "@/features/auth/google";
import { toast } from "@/features/ui/uiSlice";

/**
 * The backend redirects here after a successful Google sign-in. It has already set the
 * HttpOnly refresh cookie; no token is in the URL. The normal startup bootstrap
 * (refresh cookie -> access token -> /users/me) signs the user in, so this page just
 * waits for that result. `?result=success` can be typed by anyone, which is harmless:
 * without a valid cookie the bootstrap simply fails.
 */
export default function OAuthCallbackPage() {
  useDocumentTitle("Signing in");
  const status = useAppSelector(selectAuthStatus);
  const user = useAppSelector(selectUser);
  const dispatch = useAppDispatch();
  const navigate = useNavigate();
  const handled = useRef(false); // StrictMode runs effects twice; act once

  useEffect(() => {
    if (status !== "authenticated" || handled.current) return;
    handled.current = true;
    dispatch(toast.success(`Signed in as ${user?.email ?? "your Google account"}`));
    navigate(consumeReturnTo(), { replace: true });
  }, [status, user, dispatch, navigate]);

  if (status === "unauthenticated")
    return (
      <section className="card checkout-return">
        <h1>Google sign-in didn't complete</h1>
        <p className="muted">Your session could not be started. Please try again.</p>
        <Link to="/login" className="btn btn-primary btn-md">
          Back to sign in
        </Link>
      </section>
    );

  return (
    <section className="card checkout-return">
      <Spinner size={36} label="Signing you in" />
      <h1>Signing you in…</h1>
    </section>
  );
}
