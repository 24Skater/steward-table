import path from "node:path";
import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  // Components are written for the automatic runtime; tsconfig says "preserve".
  esbuild: { jsx: "automatic" },
  test: {
    environment: "node",
    // The database tests are slow on a busy machine; 5 seconds failed them for that alone.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    setupFiles: ["./tests/setup.ts"],
    // Playwright owns tests/e2e (run via `playwright test`); keep them out of vitest.
    // So that a test can stand in the request Auth.js reads its headers from.
    server: { deps: { inline: ["next-auth"] } },
    exclude: [...configDefaults.exclude, "tests/e2e/**"],
    coverage: {
      provider: "v8",
      reporter: ["text", "json", "html"],
      exclude: ["node_modules", ".next", "tests"],
    },
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "."),
    },
  },
});
