/**
 * Full-page navigation to another site (Google, Stripe). Kept in its own module so
 * tests can mock it: jsdom doesn't let tests spy on `window.location.assign`.
 */
export function redirectTo(url: string): void {
  window.location.assign(url);
}
