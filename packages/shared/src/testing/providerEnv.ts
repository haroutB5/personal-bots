// oxlint-disable effecttsgo/node-builtin-import -- runs once at test setup, outside any Effect runtime.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterAll, inject } from "vite-plus/test";

// Agent shells carry real provider credentials (CLIProxy sets ANTHROPIC_AUTH_TOKEN and
// ANTHROPIC_BASE_URL) and the agent's own T3 state. Tests that read the ambient environment
// then pass or fail by who runs them. Tests that need one of these variables set it
// themselves. Set T3CODE_TEST_KEEP_PROVIDER_ENV=1 to keep them, for example for a live run.
const PROVIDER_ENV_PREFIXES = [
  "ANTHROPIC_",
  "CLAUDE_",
  "CODEX_",
  "OPENAI_",
  "OPENCODE_",
  "T3CODE_",
];

const KEPT_ENV = new Set([
  // CI sets these so the transfer budget and wire benchmark tests write reports for the job summary.
  "T3CODE_TRANSFER_BUDGET_REPORT_PATH",
  "T3CODE_TRANSFER_BUDGET_RESULT_PATH",
  "T3CODE_TRANSFER_BUDGET_SCENARIOS_PATH",
  "T3CODE_WIRE_BENCHMARK_REPORT_PATH",
  "T3CODE_WIRE_BENCHMARK_RESULT_PATH",
  "T3CODE_CLIENT_WIRE_BENCHMARK_REPORT_PATH",
  "T3CODE_CLIENT_WIRE_BENCHMARK_RESULT_PATH",
  // Opt-in: points the HtmlRender tests at a headless browser, which they skip without.
  "T3CODE_TEST_HEADLESS_SHELL",
]);

if (process.env.T3CODE_TEST_KEEP_PROVIDER_ENV !== "1") {
  for (const key of Object.keys(process.env)) {
    if (KEPT_ENV.has(key)) continue;
    if (PROVIDER_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) {
      delete process.env[key];
    }
  }
}

// OpenCode, Muse and the editor probes read auth and databases under XDG_DATA_HOME, so an
// ambient value points the suite at the developer's own accounts. Each worker gets an empty
// data home instead. Tests that need a layout write their own and pass it explicitly.
if (process.env.T3CODE_TEST_KEEP_PROVIDER_ENV !== "1") {
  // The run root comes from xdgGlobalSetup through Vitest's provided context; a
  // setup file runs before any test, so the context is always available here.
  const runRoot = (() => {
    try {
      return (inject as (key: string) => unknown)("T3CODE_TEST_XDG_ROOT") as string | undefined;
    } catch {
      return undefined;
    }
  })();
  const root = runRoot ?? NodeOS.tmpdir();
  const dataHome = NodeFS.mkdtempSync(NodePath.join(root, "t3-test-xdg-data-"));
  process.env.XDG_DATA_HOME = dataHome;
  // A worker can end without firing process exit, which leaked one dir per test
  // file until /tmp filled. afterAll runs per file; exit stays as the fallback.
  const cleanup = () => {
    NodeFS.rmSync(dataHome, { recursive: true, force: true });
  };
  afterAll(cleanup);
  process.once("exit", cleanup);
}
