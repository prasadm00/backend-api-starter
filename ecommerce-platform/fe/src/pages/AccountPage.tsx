import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useAppDispatch, useAppSelector } from "@/app/hooks";
import { useDocumentTitle } from "@/hooks/useDocumentTitle";
import { Button } from "@/components/ui/Button";
import { selectUser } from "@/features/auth/authSlice";
import { useStartGoogleLinkMutation } from "@/features/auth/authApi";
import { googleErrorMessage, rememberReturnTo } from "@/features/auth/google";
import { toast } from "@/features/ui/uiSlice";
import { redirectTo } from "@/lib/navigation";

export default function AccountPage() {
  useDocumentTitle("Account");
  const user = useAppSelector(selectUser);
  const dispatch = useAppDispatch();
  const [params, setParams] = useSearchParams();
  const [startGoogleLink] = useStartGoogleLinkMutation();
  const [redirecting, setRedirecting] = useState(false);

  // The backend redirects back with ?google=linked|already_linked or ?google_error=CODE.
  const linkError = googleErrorMessage(params.get("google_error"), "link");
  const linkResult = params.get("google");

  useEffect(() => {
    if (!linkResult) return;
    dispatch(
      toast.success(
        linkResult === "already_linked"
          ? "Google is already linked to this account."
          : "Google account linked. You can now sign in with Google.",
      ),
    );
    // Drop the one-time flag so a reload doesn't repeat the toast.
    setParams({}, { replace: true });
  }, [linkResult, dispatch, setParams]);

  const linkGoogle = async () => {
    setRedirecting(true);
    try {
      const url = await startGoogleLink().unwrap();
      rememberReturnTo("/account");
      redirectTo(url);
    } catch {
      setRedirecting(false);
    }
  };

  if (!user) return null; // RequireAuth guarantees a user; this satisfies the type checker

  return (
    <section className="card stack" style={{ maxWidth: 520 }}>
      <h1>Account</h1>
      <dl className="kv">
        <dt>Email</dt>
        <dd>{user.email}</dd>
        <dt>Roles</dt>
        <dd>{user.roles.join(", ")}</dd>
        <dt>User ID</dt>
        <dd>
          <code>{user.id}</code>
        </dd>
      </dl>

      <div className="stack">
        <h2>Sign-in methods</h2>
        {linkError && (
          <div className="callout callout-danger" role="alert">
            {linkError}
          </div>
        )}
        <p className="muted small">
          Link your Google account to sign in without a password. The Google account can have a
          different email address.
        </p>
        <div>
          <Button variant="secondary" onClick={linkGoogle} loading={redirecting}>
            Link Google account
          </Button>
        </div>
      </div>

      <Link to="/orders">View your orders →</Link>
    </section>
  );
}
