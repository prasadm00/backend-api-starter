/**
 * Google OAuth helpers shared by the button, the callback page and the account page.
 *
 * The flow is a full-page redirect (Google can't run inside our SPA), so anything we
 * want to remember across it, like where to send the user afterwards, goes into
 * sessionStorage: it survives the redirect but is scoped to this tab.
 */
const RETURN_KEY = "shopwave.oauth.returnTo";

export function rememberReturnTo(path: string) {
  try {
    sessionStorage.setItem(RETURN_KEY, path);
  } catch {
    /* ignore */
  }
}

/** Reads and clears the saved path. Only same-app paths are accepted (no open redirect). */
export function consumeReturnTo(): string {
  try {
    const value = sessionStorage.getItem(RETURN_KEY);
    sessionStorage.removeItem(RETURN_KEY);
    if (value && value.startsWith("/") && !value.startsWith("//")) return value;
  } catch {
    /* ignore */
  }
  return "/";
}

/** The backend only sends short codes; the wording lives here. */
export function googleErrorMessage(code: string | null, mode: "login" | "link"): string | null {
  if (!code) return null;
  switch (code) {
    case "CANCELLED":
      return "Google sign-in was cancelled.";
    case "CONFLICT":
      return mode === "login"
        ? "This email already has a password account. Sign in with your password, then link Google from your Account page."
        : "That Google account is already linked to a different user.";
    case "UNAUTHORIZED":
      return "The Google sign-in session expired or was invalid. Please try again.";
    case "OAUTH_UNAVAILABLE":
      return "Google sign-in is not available right now.";
    default:
      return "Google sign-in failed. Please try again.";
  }
}
