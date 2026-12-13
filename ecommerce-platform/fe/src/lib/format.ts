const moneyFormatters = new Map<string, Intl.NumberFormat>();

/** Formats a money amount; accepts numbers or the decimal strings the API returns. */
export function formatMoney(amount: number | string, currency = "USD"): string {
  let fmt = moneyFormatters.get(currency);
  if (!fmt) {
    // Intl formatters are expensive to build, so cache one per currency.
    fmt = new Intl.NumberFormat(undefined, { style: "currency", currency });
    moneyFormatters.set(currency, fmt);
  }
  return fmt.format(typeof amount === "string" ? Number(amount) : amount);
}

/** Converts a price to integer minor units (cents) so sums never suffer float drift. */
export const toMinor = (amount: number | string): number => Math.round(Number(amount) * 100);
export const fromMinor = (minor: number): number => minor / 100;

export function formatDate(iso: string): string {
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(
    new Date(iso),
  );
}

/** "03:42"-style countdown from milliseconds. */
export function formatCountdown(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(total / 60)
    .toString()
    .padStart(2, "0");
  const s = (total % 60).toString().padStart(2, "0");
  return `${m}:${s}`;
}

export const clamp = (n: number, min: number, max: number) => Math.min(Math.max(n, min), max);

export const shortId = (id: string) => id.slice(0, 8).toUpperCase();
