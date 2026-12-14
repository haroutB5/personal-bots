import "vite-plus/test/config";
import { defineConfig } from "vite-plus";

// hbots: this package is not an upstream project, so it keeps its own plain test
// config instead of inheriting the repo-root one (which now caches and scopes
// tests for upstream's packages).
export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    // @effect/vitest is installed in a pnpm variant of its own here (this package
    // lists typescript), so left external it loads a second copy of vitest and
    // every describe() fails with "reading 'config'". Inlined, it shares the runner's.
    server: { deps: { inline: [/@effect[\\/]vitest/] } },
  },
});
