import "vite-plus/test/config";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { defineConfig } from "vite-plus";

// Files that replace a module or a global need a fresh module graph; the rest share their worker's, so
// react-native stubs and our own modules load once per worker, not once per file.
const TESTS = ["src/**/*.test.ts", "scripts/**/*.test.ts"];
const MOCKING = NodeFS.globSync(TESTS, { cwd: import.meta.dirname }).filter((file) =>
  /\bvi\.(?:mock|doMock|resetModules|stubGlobal|stubEnv)\(/.test(
    NodeFS.readFileSync(NodePath.join(import.meta.dirname, file), "utf8"),
  ),
);

export default defineConfig({
  test: {
    environment: "node",
    // React's production build has no act(): a shell with NODE_ENV=production (the bot hosts)
    // must not turn the reconciler tests into "act is not a function" when run directly.
    env: { NODE_ENV: "test" },
    // The repack tests run the real build scripts with stand-in tools, a few seconds each.
    hookTimeout: 60_000,
    testTimeout: 60_000,
    projects: [
      { extends: true, test: { name: "shared", isolate: false, include: TESTS, exclude: MOCKING } },
      { extends: true, test: { name: "isolated", include: MOCKING } },
    ],
  },
});
