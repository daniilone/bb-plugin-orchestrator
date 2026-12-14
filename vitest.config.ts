import { fileURLToPath, URL } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@": fileURLToPath(new URL(".", import.meta.url)),
    },
  },
  test: {
    environment: "node",
    globalSetup: ["@get-bb/plugin-sdk/testing/vitest-global-setup"],
    hookTimeout: 30_000,
    testTimeout: 30_000,
  },
});