/**
 * Typed, validated build-time configuration.
 *
 * Vite inlines `import.meta.env.VITE_*` at build time. Validating once here means a
 * missing or invalid value fails loudly on startup instead of causing odd bugs later.
 * Never put secrets in VITE_ variables: they end up in the public bundle.
 */
import { z } from "zod";

const schema = z.object({
  VITE_API_BASE_URL: z.string().min(1).default("/api/v1"),
  VITE_APP_NAME: z.string().min(1).default("ShopWave"),
});

const parsed = schema.safeParse(import.meta.env);
if (!parsed.success) {
  throw new Error(`Invalid frontend environment: ${parsed.error.message}`);
}

export const env = {
  apiBaseUrl: parsed.data.VITE_API_BASE_URL.replace(/\/$/, ""),
  appName: parsed.data.VITE_APP_NAME,
  isDev: import.meta.env.DEV,
} as const;
