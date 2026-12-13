/// <reference types="vitest/config" />
import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath, URL } from "node:url";

// The browser only ever talks to its own origin ("/api/..."). In development the
// Vite server proxies that to the backend; in production nginx does the same.
// Same-origin means no CORS preflights and the HttpOnly refresh cookie "just works".
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  const apiTarget = env.API_PROXY_TARGET || "http://localhost:3000";

  return {
    plugins: [react()],
    resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
    server: {
      port: 5180,
      strictPort: true,
      proxy: { "/api": { target: apiTarget } },
    },
    preview: { port: 5180, proxy: { "/api": { target: apiTarget } } },
    build: {
      sourcemap: true,
      rolldownOptions: {
        output: {
          // Vendor chunks change rarely, so browsers keep them cached across app deploys.
          codeSplitting: {
            groups: [
              { name: "react", test: /node_modules[\\/](react|react-dom|react-router|scheduler)/ },
              {
                name: "redux",
                test: /node_modules[\\/](@reduxjs|redux|react-redux|immer|reselect)/,
              },
              { name: "forms", test: /node_modules[\\/](zod|react-hook-form|@hookform)/ },
            ],
          },
        },
      },
    },
    test: {
      environment: "jsdom",
      globals: true,
      setupFiles: ["./src/test/setup.ts"],
      css: false,
      // Absolute API URL in tests: Node's fetch cannot resolve relative URLs.
      env: { VITE_API_BASE_URL: "http://localhost/api/v1" },
    },
  };
});
