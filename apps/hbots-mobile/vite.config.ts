import "vite-plus/test/config";
import { defineConfig } from "vite-plus";

export default defineConfig({
  test: {
    environment: "node",
    // React's production build has no act(): a shell with NODE_ENV=production (the bot hosts)
    // must not turn the reconciler tests into "act is not a function" when run directly.
    env: { NODE_ENV: "test" },
    include: ["src/**/*.test.ts", "scripts/**/*.test.ts"],
  },
});
