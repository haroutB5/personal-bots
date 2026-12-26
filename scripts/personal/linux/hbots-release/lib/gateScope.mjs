// Changed-path planning for the release gates. One registry, one plan per check:
// a check is skipped, run whole, or run with selected args. A path outside every
// row, the toolchain list and NO_CHECK stops the plan instead of running all.
// The same module feeds the gate-evidence collector, the runner seal and the
// builder command, and reads at a commit so all three get the same answer.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeURL from "node:url";
import {
  ALLOWANCE_FILE,
  FORK_TEST_ROOTS,
  KOTLIN_TEST,
  REPORT_MODE_LINE,
  TEST_NAME,
  budgetLines,
  isFailing,
  isForkTest,
  judgeChange,
  newAllowances,
} from "./testBudget.mjs";
import { GATES_FILE, gateChanges, gateDefsFromBase } from "./gateDefs.mjs";
import {
  PACKAGE_FILE,
  RELEASE_SUBJECT,
  STAMP_MODE_FILE,
  judgeStamps,
  readMode,
  stampLines,
  versionOnlyChange,
} from "./verifyStamp.mjs";
import {
  SERVER_ALWAYS,
  SERVER_GATE_DIRS,
  fsReader,
  gitReader,
  selectServerTests,
  selectServerTestsDetailed,
} from "./serverTestSelect.mjs";

export const APP_VERSION = "scripts/personal/app-version.txt";
export const PARITY_MATRIX = "scripts/personal/parity/parity.json";
export const PKGS = "packages/";
export const SERVER_PKGS_EXCEPT = ["packages/personal-client/", "packages/client-runtime/"];

// The runner every server-tests command goes through, its file list, and the gate files
// that hold the commands. A change to any of them changes how every server test runs.
export const SERVER_RUNNER_PATHS = [
  "scripts/personal/node/server-test-lane.mjs",
  "scripts/personal/node/server-isolated-tests.txt",
  "scripts/personal/node/gates-linux.json",
  GATES_FILE,
];

// Files that make every check run whole. A dependency or runtime change can move
// anything a gate reads.
export const TOOLCHAIN = [
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  ".pnpmfile.cjs",
  ".node-version",
  "vite.config.ts",
  "tsconfig.base.json",
  "tsconfig.effect.json",
  ".npmrc",
  ".oxlintrc.json",
  ".oxfmtrc.json",
  ".env.test",
  "tsconfig.json",
  "vite.config.mts",
  "vitest.config.ts",
  "vitest.workspace.ts",
  "patches/",
  "scripts/lib/",
  // The root vite config imports infra/task-cache and loads the oxlint plugin as a
  // lint plugin; whether a gate lint reads it is unproven, so a change runs all.
  "infra/task-cache/",
  "oxlint-plugin-t3code/",
];

// Paths a gate reads although their area is not one of its inputs.
export const GATED_PATHS = [
  "apps/hbots-mobile/src/pairing.ts",
  "apps/hbots-mobile/src/dpop.ts",
  "docs/user/t3-connect-troubleshooting.md",
];
// Markdown under these trees can become a code input (a ?raw import, a prompt
// or skill file); markdown elsewhere is documentation.
export const CODE_TREES = ["apps/server/", "apps/web/", "packages/"];

// No check reads these. The completeness test keeps this list honest.
export const NO_CHECK = [
  "docs/",
  ".github/",
  "apps/desktop/",
  "apps/mobile/",
  "apps/mobile-nitro/",
  "apps/marketing/",
  "apps/docs/",
  ".cargo/",
  "infra/",
  "evals/",
  "native/",
  "assets/",
  "migrate/",
  "packaging/",
  "third-party-licenses/",
  ".vite-hooks/",
  ".vscode/",
  // Upstream script folders and root files, named one by one so a new one stops the plan.
  "scripts/fixtures/",
  "scripts/licenses/",
  "scripts/metrics/",
  "scripts/mobile-audit/",
  "scripts/mobile-behavior/",
  "scripts/mobile-e2e/",
  "scripts/npm-launcher/",
  "scripts/scenarios/",
  ".coderabbit.config.ts",
  ".env.example",
  ".gitattributes",
  ".gitignore",
  ".task-cache.json",
  ".vercelignore",
  "LICENSE",
  "knip.jsonc",
  "t3.json",
  "third-party-licenses.config.json",
  "scripts/personal/perf/",
  "scripts/personal/qa/",
  "scripts/personal/contract/",
  "qa/verify-skills/",
  PARITY_MATRIX,
  ".repos/",
  ".agents/",
  ".claude/",
  ".cursor/",
  ".devcontainer/",
  ".macroscope/",
  // Lint config of the i18n:untranslated counter only.
  "vite.i18n-audit.config.ts",
];

export const E2E_CORE_JOURNEYS = [
  "bots-list-chat",
  "new-chat-named",
  "delegate-task",
  "chats-search",
  "long-press-reply",
  "continue-chat",
  "revoked-session",
];
export const E2E_RESILIENCE_JOURNEYS = [
  "offline-queue",
  "offline-network",
  "cold-load-drop",
  "offline-screens",
  "stale-deploy",
];
// The resilience journeys check server behaviour too (exactly-once delivery in the
// server database, /version.txt, chunk 404s), so a server change runs them.
const E2E_RESILIENCE_INPUTS = [
  "apps/server/",
  "apps/web/",
  "packages/client-runtime/",
  "packages/personal-client/",
  "scripts/personal/e2e/",
  "scripts/personal/node/e2e-lanes.mjs",
  "scripts/personal/node/e2e-smoke.mjs",
  "scripts/personal/testing/",
];

// One row per check. `inputs` and `except` are prefixes, exact paths, or
// prefixes with one `*` segment. `select` names the selector that fills args.
// `whole` lists inputs that run the check whole instead of selected; `neverWhole` the
// ones that never do, whatever WHOLE_TRIGGERS says.
export const CHECKS = {
  "server-tests": {
    inputs: [
      "apps/server/",
      PKGS,
      ...GATED_PATHS,
      "scripts/personal/adblock/",
      "scripts/personal/dsh-runtime/",
      "scripts/personal/updates/",
      "scripts/personal/sync/",
      "scripts/personal/testing/",
      ...SERVER_RUNNER_PATHS,
    ],
    except: SERVER_PKGS_EXCEPT,
    whole: SERVER_RUNNER_PATHS,
    select: "serverTests@1",
  },
  "server-tsc": {
    inputs: ["apps/server/", PKGS],
    except: SERVER_PKGS_EXCEPT,
  },
  "web-tests": {
    inputs: ["apps/web/", PKGS],
  },
  "web-tsc": {
    inputs: ["apps/web/", PKGS],
  },
  "personal-client": {
    inputs: [
      "packages/personal-client/",
      "packages/client-runtime/",
      "packages/contracts/",
      "packages/shared/",
    ],
  },
  "hbots-mobile": {
    inputs: ["apps/hbots-mobile/", PKGS, APP_VERSION],
    except: ["apps/hbots-mobile/modules/*/android/"],
  },
  "hbots-mobile-kotlin": {
    inputs: [
      "apps/hbots-mobile/modules/*/android/",
      "apps/hbots-mobile/modules/*/expo-module.config.json",
      "apps/hbots-mobile/plugins/",
      "apps/hbots-mobile/app.config.ts",
    ],
    select: "kotlinModules@1",
  },
  e2e: {
    inputs: [
      "apps/server/",
      "apps/web/",
      PKGS,
      "scripts/personal/e2e/",
      "scripts/personal/node/e2e-lanes.mjs",
      "scripts/personal/node/e2e-smoke.mjs",
      "scripts/personal/testing/",
    ],
    select: "e2eJourneys@1",
  },
  parity: {
    inputs: [
      "apps/web/",
      "apps/hbots-mobile/",
      "packages/personal-client/",
      "scripts/personal/parity/",
    ],
    except: ["apps/hbots-mobile/package.json", PARITY_MATRIX],
  },
  "release-tools": {
    inputs: [
      "scripts/personal/linux/",
      "scripts/personal/node/",
      "scripts/personal/migration-check.cjs",
      "scripts/personal/sqlite-",
      "scripts/personal/copy-externals.mjs",
      "scripts/personal/idle-classification-",
      "scripts/personal/dsh-runtime/",
      "scripts/personal/release-runner/",
      // The planner's own tests plan over the real server tree: a new server test or import
      // can break them (47f8f7880927 went out with a wrong expected count).
      "apps/server/",
    ],
    // A server config or manifest says nothing about these tools: the planner tests are enough.
    neverWhole: ["apps/server/"],
    select: "releaseTools@1",
  },
};
export const CHECK_IDS = Object.keys(CHECKS);

// Files a test runner loads through its config, so no import reaches them: a
// vitest or vite config, a setup or globalSetup file, shard weights, a tsconfig,
// a package manifest, and the shared test helpers. Any of them in a check's
// inputs runs that check whole, never selected.
const WHOLE_TRIGGERS = [
  /(?:^|\/)(?:vite|vitest)(?:\.[\w-]+)?\.config\.[cm]?[jt]s$/,
  /(?:^|\/)tsconfig[^/]*\.json$/,
  /\.setup\.[cm]?[jt]sx?$/,
  /(?:^|\/)[^/]*[gG]lobalSetup[^/]*\.[cm]?[jt]sx?$/,
  /(?:^|\/)shardWeights\.json$/,
  /(?:^|\/)package\.json$/,
  /^apps\/server\/src\/testUtils\//,
  /^packages\/shared\/src\/testing\//,
];
const forcesWhole = (file) => WHOLE_TRIGGERS.some((pattern) => pattern.test(file));

const matches = (file, pattern) => {
  if (pattern.includes("*")) {
    const body = pattern
      .split("*")
      .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
      .join("[^/]+");
    return new RegExp(`^${body}`).test(file);
  }
  // A trailing "-" names a file family (`sqlite-*.cjs`); a trailing "/" a folder.
  return pattern.endsWith("/") || pattern.endsWith("-")
    ? file.startsWith(pattern)
    : file === pattern;
};
const matchesAny = (file, patterns) => patterns.some((pattern) => matches(file, pattern));
const isPlainDoc = (file) =>
  file.endsWith(".md") && !CODE_TREES.some((tree) => file.startsWith(tree));
const isUnsafe = (file) =>
  !file || file.startsWith("/") || file.includes("\\") || file.split("/").includes("..");

/**
 * How one path is read: `toolchain`, `none`, one or more check ids, or unmapped.
 * Plain docs and exact NO_CHECK paths win over a row's broad prefix, which is
 * why a mobile README does not run the mobile gate.
 */
export function classifyPath(file) {
  if (typeof file !== "string" || isUnsafe(file)) return { kind: "unmapped", checks: [] };
  if (matchesAny(file, TOOLCHAIN)) return { kind: "toolchain", checks: [] };
  // A file a gate reads by name runs that gate and also every check of its own
  // area, so the phone tests still run for apps/hbots-mobile/src/pairing.ts.
  const named = GATED_PATHS.includes(file)
    ? CHECK_IDS.filter((id) => CHECKS[id].inputs.includes(file))
    : [];
  if (isPlainDoc(file) || NO_CHECK.includes(file))
    return named.length ? { kind: "check", checks: named } : { kind: "none", checks: [] };
  const checks = CHECK_IDS.filter((id) => {
    const row = CHECKS[id];
    return (
      named.includes(id) ||
      (row.inputs.some((pattern) => matches(file, pattern)) && !matchesAny(file, row.except ?? []))
    );
  });
  if (checks.length) return { kind: "check", checks };
  if (matchesAny(file, NO_CHECK)) return { kind: "none", checks: [] };
  // A ps1 helper directly under scripts/personal is retired tooling.
  if (
    file.startsWith("scripts/personal/") &&
    !file.slice("scripts/personal/".length).includes("/") &&
    file.endsWith(".ps1")
  )
    return { kind: "none", checks: [] };
  // Upstream scripts sitting directly under scripts/ are not shipped and no gate reads them.
  if (/^scripts\/[^/]+\.(?:ts|mjs|cjs|js|json|py|ps1|sh)$/.test(file))
    return { kind: "none", checks: [] };
  return { kind: "unmapped", checks: [] };
}

const moduleTask = (name) => `:${name}:testDebugUnitTest`;

// Every module with an android folder, and the ones among them that have unit tests.
function kotlinModules(reader) {
  const tested = new Set();
  const all = new Set();
  for (const file of reader.listFiles("apps/hbots-mobile/modules")) {
    const module = /^apps\/hbots-mobile\/modules\/([^/]+)\/android\//.exec(file);
    if (module) all.add(module[1]);
    const test = /^apps\/hbots-mobile\/modules\/([^/]+)\/android\/src\/test\//.exec(file);
    if (test) tested.add(test[1]);
  }
  const deps = new Map();
  for (const name of all) {
    const gradle = ["build.gradle", "build.gradle.kts"]
      .map((file) => reader.read(`apps/hbots-mobile/modules/${name}/android/${file}`) ?? "")
      .join("\n")
      // A commented-out project() is not a dependency. Strings are matched first and
      // kept, so a "/*" in a glob or a "//" in a URL never opens a comment.
      .replace(
        /("""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')|\/\*[\s\S]*?\*\/|\/\/.*$/gm,
        (_match, string) => string ?? " ",
      );
    deps.set(
      name,
      // Any configuration (implementation, api, testImplementation, ...) and either
      // call form: `x project(':a')` or `x(project(":a"))`, with `path:` or the
      // Kotlin DSL `path =` allowed.
      [...gradle.matchAll(/project\(\s*(?:path\s*[:=]\s*)?['"]:([^'":]+)['"]/g)].map((m) => m[1]),
    );
  }
  return { names: [...tested].sort(), all, deps };
}

function selectKotlin({ reader, changedPaths }) {
  const { names, all, deps } = kotlinModules(reader);
  const everyTask = names.map(moduleTask);
  const hit = new Set();
  for (const file of changedPaths) {
    if (file === "apps/hbots-mobile/app.config.ts" || file.startsWith("apps/hbots-mobile/plugins/"))
      return { args: everyTask, count: everyTask.length, unit: "Gradle tasks" };
    const moduleFile =
      /^apps\/hbots-mobile\/modules\/([^/]+)\/(?:android\/|expo-module\.config\.json)/.exec(file);
    if (moduleFile) hit.add(moduleFile[1]);
  }
  const selected = new Set(hit);
  let grew = true;
  while (grew) {
    grew = false;
    for (const [name, dependencies] of deps) {
      if (selected.has(name)) continue;
      if (dependencies.some((dep) => selected.has(dep))) {
        selected.add(name);
        grew = true;
      }
    }
  }
  const args = names.filter((name) => selected.has(name)).map(moduleTask);
  // A changed module with no unit tests and no tested dependent has nothing to run.
  const untested = [...hit].filter((name) => !names.includes(name) && all.has(name)).sort();
  return { args, count: args.length, unit: "Gradle tasks", untested };
}

function selectE2e({ changedPaths }) {
  const resilience = changedPaths.some((file) => matchesAny(file, E2E_RESILIENCE_INPUTS));
  const args = [...E2E_CORE_JOURNEYS, ...(resilience ? E2E_RESILIENCE_JOURNEYS : [])];
  return { args, count: args.length, unit: "journeys" };
}

const RELEASE_TOOL_GROUPS = [
  {
    prefix: "apps/server/",
    tests: [
      "scripts/personal/linux/hbots-release/tests/gate-scope.test.mjs",
      "scripts/personal/linux/hbots-release/tests/golden-selection.test.mjs",
      "scripts/personal/linux/hbots-release/tests/planner-replay.test.mjs",
    ],
  },
  {
    prefix: "scripts/personal/linux/hbots-release/",
    tests: ["scripts/personal/linux/hbots-release/tests"],
  },
  {
    prefix: "scripts/personal/linux/dev-team-tools/",
    tests: [
      "scripts/personal/linux/dev-team-tools/tools.test.mjs",
      "scripts/personal/linux/dev-team-tools/gate-runner.test.mjs",
      "scripts/personal/linux/dev-team-tools/linux-ports.test.mjs",
    ],
  },
  {
    prefix: "scripts/personal/linux/",
    tests: [
      "scripts/personal/linux/hbots-release/tests",
      "scripts/personal/linux/dev-team-tools/tools.test.mjs",
      "scripts/personal/linux/dev-team-tools/gate-runner.test.mjs",
      "scripts/personal/linux/dev-team-tools/linux-ports.test.mjs",
    ],
  },
  { prefix: "scripts/personal/node/", tests: ["scripts/personal/node/test"] },
  {
    prefix: "scripts/personal/migration-check.cjs",
    tests: ["scripts/personal/node/test"],
  },
  {
    prefix: "scripts/personal/sqlite-",
    tests: ["scripts/personal/sqlite-snapshot.test.cjs", "scripts/personal/node/test"],
  },
  {
    prefix: "scripts/personal/copy-externals.mjs",
    tests: ["scripts/personal/node/test"],
  },
  {
    prefix: "scripts/personal/idle-classification-",
    tests: ["scripts/personal/idle-classification-16654.test.mjs"],
  },
];

function expandTests(reader, entries) {
  const files = new Set();
  for (const entry of entries) {
    if (reader.exists(entry)) files.add(entry);
    else
      for (const file of reader.listFiles(entry))
        if (/\.test\.(?:mjs|cjs|js)$/.test(file)) files.add(file);
  }
  return [...files].sort();
}

// A release-tool test reads files by name from wherever they sit, so the folder
// groups above are not enough. A changed file also selects every test whose source
// names its file name or the folder directly above it. Names every test mentions
// say nothing and are left out.
const NOT_A_READ_NAME = new Set([
  "package.json",
  "package-lock.json",
  "README.md",
  "index.mjs",
  "index.cjs",
  "index.js",
]);
const NOT_A_READ_DIR = new Set([
  "server",
  "src",
  "scripts",
  "personal",
  "linux",
  "node",
  "lib",
  "bin",
  "test",
  "tests",
  "fixtures",
  "golden",
  "fake",
  "hbots-release",
  "dev-team-tools",
]);

function readNames(file) {
  const parts = file.split("/");
  const name = parts.at(-1);
  const dir = parts.at(-2);
  return [
    ...(NOT_A_READ_NAME.has(name) ? [] : [name]),
    ...(dir && !NOT_A_READ_DIR.has(dir) ? [dir] : []),
  ];
}

function testsReading({ reader, changedPaths, tests }) {
  const names = new Set(
    changedPaths
      .filter((file) => classifyPath(file).checks.includes("release-tools"))
      .flatMap(readNames),
  );
  if (names.size === 0) return [];
  const escaped = [...names].map((name) => name.replace(/[.+?^${}()|[\]\\]/g, "\\$&"));
  const mention = new RegExp(`(?<![\\w.-])(?:${escaped.join("|")})(?![\\w-])`);
  reader.prefetch?.(tests);
  return tests.filter((test) => mention.test(reader.read(test) ?? ""));
}

function selectReleaseTools({ reader, changedPaths }) {
  const everyTest = expandTests(reader, [
    ...new Set(RELEASE_TOOL_GROUPS.flatMap((group) => group.tests)),
  ]);
  const tests = new Set();
  for (const file of changedPaths)
    for (const group of RELEASE_TOOL_GROUPS)
      if (file.startsWith(group.prefix))
        for (const test of expandTests(reader, group.tests)) tests.add(test);
  for (const test of testsReading({ reader, changedPaths, tests: everyTest })) tests.add(test);
  const args = [...tests].sort();
  return { args, count: args.length, unit: "test files" };
}

// Test files that some gate command runs, read off the gate commands in
// gates-linux.scoped.json. Everything else that is a test by name runs in no gate, so a
// plan never looks as if it ran a changed test that nothing ran.
const GATE_TEST_RULES = [
  // server-tests
  (file) =>
    (SERVER_GATE_DIRS.some((dir) => file.startsWith(`apps/server/${dir}/`)) &&
      /\.test\.tsx?$/.test(file)) ||
    SERVER_ALWAYS.some((test) => file === `apps/server/${test}`),
  // web-tests: the unit project, so no .browser.test files
  (file) =>
    !/\.browser\.test\./.test(file) &&
    /\.test\.tsx?$/.test(file) &&
    (file.startsWith("apps/web/src/features/personal/") ||
      file === "apps/web/src/authBootstrap.test.ts" ||
      file === "apps/web/src/components/chat/providerIconUtils.test.ts"),
  // hbots-mobile: vite.config.ts includes src and scripts .test.ts
  (file) => /^apps\/hbots-mobile\/(?:src|scripts)\/.+\.test\.ts$/.test(file),
  // personal-client: no vite config, so every test file of the package; and beside it the
  // packages under it, from the repo root
  (file) =>
    /^packages\/(?:personal-client|contracts|shared|client-runtime)\//.test(file) &&
    /\.test\.tsx?$/.test(file),
  (file) => KOTLIN_TEST.test(file),
];

/** Changed test files, present at the head, that no gate runs. */
export function testsNoGateRuns(changedPaths, reader) {
  const releaseTools = new Set(
    expandTests(reader, [...new Set(RELEASE_TOOL_GROUPS.flatMap((group) => group.tests))]),
  );
  return changedPaths.filter(
    (file) =>
      (TEST_NAME.test(file) || KOTLIN_TEST.test(file)) &&
      reader.exists(file) &&
      !releaseTools.has(file) &&
      !GATE_TEST_RULES.some((rule) => rule(file)),
  );
}

function selectFor(id, { reader, changedPaths }) {
  if (id === "server-tests") {
    const found = selectServerTests({ reader, changedPaths });
    // The always-run tests are the least a server-tests run is allowed to be, so a
    // selection no test reaches names them instead of naming nothing.
    const args = found.length ? found : [...SERVER_ALWAYS];
    return { args, count: args.length, unit: "test files" };
  }
  if (id === "hbots-mobile-kotlin") return selectKotlin({ reader, changedPaths });
  if (id === "e2e") return selectE2e({ changedPaths });
  if (id === "release-tools") return selectReleaseTools({ reader, changedPaths });
  throw new Error(`check ${id} has no selector`);
}

function wholeArgs(id, reader) {
  if (id === "server-tests") return [...SERVER_GATE_DIRS];
  if (id === "hbots-mobile-kotlin") return kotlinModules(reader).names.map(moduleTask);
  if (id === "e2e") return [...E2E_CORE_JOURNEYS, ...E2E_RESILIENCE_JOURNEYS];
  if (id === "release-tools")
    return expandTests(reader, [...new Set(RELEASE_TOOL_GROUPS.flatMap((group) => group.tests))]);
  return undefined;
}

const listed = (files) => files.slice(0, 4).join(", ") + (files.length > 4 ? ", ..." : "");
const describeRow = (row) =>
  row.inputs
    .filter((pattern) => !GATED_PATHS.includes(pattern) && !row.whole?.includes(pattern))
    .map((pattern) => (pattern.endsWith("/") ? pattern.slice(0, -1) : pattern))
    .join(", ") + (row.except?.length ? ` (not ${row.except.join(", ")})` : "");

/**
 * Plan every check for a changed-path list. Returns `{error:"unmapped", paths}`
 * for a path no row, no toolchain entry and no NO_CHECK entry covers, or
 * `{changedPaths, plans}` with one skip, whole or selected plan per check.
 */
export function planChecks(paths, options = {}) {
  const reader = options.reader ?? fsReader(NodeProcess.cwd());
  if (!Array.isArray(paths) || paths.length === 0)
    return {
      changedPaths: [],
      plans: CHECK_IDS.map((id) => ({
        id,
        mode: "whole",
        reason: "no changed paths to classify; every check runs whole",
        ...(wholeArgs(id, reader) ? { args: wholeArgs(id, reader) } : {}),
      })),
      summary: "RUN every check whole (no changed paths to classify)",
    };
  const changedPaths = [];
  const toolchain = [];
  const hits = Object.fromEntries(CHECK_IDS.map((id) => [id, []]));
  const unmapped = [];
  for (const value of paths) {
    const file = typeof value === "string" ? value.trim() : value;
    if (typeof file !== "string" || isUnsafe(file)) {
      unmapped.push(String(value));
      continue;
    }
    changedPaths.push(file);
    const kind = classifyPath(file);
    if (kind.kind === "unmapped") unmapped.push(file);
    else if (kind.kind === "toolchain") toolchain.push(file);
    else for (const id of kind.checks) hits[id].push(file);
  }
  if (unmapped.length) return { error: "unmapped", paths: unmapped };
  if (toolchain.length)
    return {
      changedPaths,
      plans: CHECK_IDS.map((id) => ({
        id,
        mode: "whole",
        reason: `toolchain changed: ${listed(toolchain)}; every check runs whole`,
        ...(wholeArgs(id, reader) ? { args: wholeArgs(id, reader) } : {}),
      })),
      summary: `RUN every check whole (toolchain changed: ${listed(toolchain)})`,
      notRun: testsNoGateRuns(changedPaths, reader),
    };
  const plans = CHECK_IDS.map((id) => {
    const row = CHECKS[id];
    if (hits[id].length === 0)
      return {
        id,
        mode: "skip",
        reason: `no changed path is an input of ${id}: ${describeRow(row)}`,
      };
    if (!row.select)
      return { id, mode: "whole", reason: `${id} inputs changed: ${listed(hits[id])}` };
    const infra = hits[id].filter(
      (file) =>
        (forcesWhole(file) && !matchesAny(file, row.neverWhole ?? [])) || row.whole?.includes(file),
    );
    if (infra.length)
      return {
        id,
        mode: "whole",
        reason: `${id} test setup or config changed: ${listed(infra)}; runs whole`,
        ...(wholeArgs(id, reader) ? { args: wholeArgs(id, reader) } : {}),
      };
    const selection = selectFor(id, { reader, changedPaths });
    // A selection that names nothing is never a green run: say why it is a skip.
    if (selection.args.length === 0)
      return {
        id,
        mode: "skip",
        reason: `${id} inputs changed (${listed(hits[id])}) but ${
          selection.untested?.length
            ? `${selection.untested.join(", ")} has no unit tests and no tested dependent`
            : "the selector found nothing to run"
        }`,
      };
    return {
      id,
      mode: "selected",
      reason: `${id} inputs changed: ${listed(hits[id])}; selected ${selection.count} ${selection.unit}`,
      selector: row.select,
      args: selection.args,
    };
  });
  const run = plans.filter((plan) => plan.mode !== "skip");
  const selected = run.filter((plan) => plan.mode === "selected");
  return {
    changedPaths,
    plans,
    notRun: testsNoGateRuns(changedPaths, reader),
    summary:
      run.length === 0
        ? "SKIP every check (no input changed)"
        : `RUN ${run.map((plan) => plan.id).join(", ")} (${selected.length} selected, ${run.length - selected.length} whole); SKIP ${
            plans
              .filter((plan) => plan.mode === "skip")
              .map((plan) => plan.id)
              .join(", ") || "none"
          }`,
  };
}

// ---- Tiers (Faster releases step 2, Harout 22 Nov 2026) -------------------------
// Blocking, before the release: preflight, typechecks, unit tests, and the server
// tests near the change (within BLOCKING_SERVER_DEPTH import hops). Async, after the
// release is live: the rest of the selected server tests, e2e, parity and the Kotlin
// unit tests. A release that changes a DB migration, or the toolchain, is not tiered:
// every check blocks, so the async tier never has to roll back across a migration
// (Harout's guard 2).
export const ASYNC_CHECKS = ["e2e", "parity", "hbots-mobile-kotlin"];
export const BLOCKING_SERVER_DEPTH = 1;
// A wide change (a shared contract, say) puts hundreds of tests within one hop. Past
// this many, the blocking tier keeps only the tests that import a changed file
// directly (depth 0); the rest run after the release.
export const BLOCKING_SERVER_MAX = 80;
export const TIER_SELECTOR_NEAR = `serverTests@1/near${BLOCKING_SERVER_DEPTH}`;
export const TIER_SELECTOR_FAR = `serverTests@1/far${BLOCKING_SERVER_DEPTH}`;
export const MIGRATION_PATHS = [
  "apps/server/src/persistence/Migrations.ts",
  "apps/server/src/persistence/Migrations/",
];
export const isMigrationPath = (file) =>
  MIGRATION_PATHS.some((p) => (p.endsWith("/") ? file.startsWith(p) : file === p));

/**
 * Split a plan from planChecks into the blocking and async tiers. Pure over the
 * reader, so the collector, the seal and the async checker get the same split.
 * Returns { tiered, reason, blocking, async }: `blocking` has one plan per check
 * (a deferred check has mode "deferred"); `async` has the plans run after release.
 */
export function tierPlans(scope, { reader }) {
  const untiered = (reason) => ({ tiered: false, reason, blocking: scope.plans, async: [] });
  if (!Array.isArray(scope?.plans)) throw new Error("tierPlans needs a plan from planChecks");
  const migrations = (scope.changedPaths ?? []).filter(isMigrationPath);
  if (migrations.length)
    return untiered(
      `DB migration changed (${listed(migrations)}): the full suite blocks before the release`,
    );
  if (/^RUN every check whole/.test(scope.summary ?? ""))
    return untiered(`${scope.summary}: every check blocks before the release`);
  const blocking = [];
  const async = [];
  for (const plan of scope.plans) {
    if (plan.mode === "skip") {
      blocking.push(plan);
      continue;
    }
    if (ASYNC_CHECKS.includes(plan.id)) {
      blocking.push({
        id: plan.id,
        mode: "deferred",
        deferredMode: plan.mode,
        reason: `runs after the release (async tier): ${plan.reason}`,
      });
      async.push(plan);
      continue;
    }
    if (plan.id === "server-tests" && plan.mode === "selected") {
      const detail = selectServerTestsDetailed({ reader, changedPaths: scope.changedPaths });
      const planned = new Set(plan.args);
      let near = plan.args.filter(
        (file) => (detail.depth.get(file) ?? 99) <= BLOCKING_SERVER_DEPTH,
      );
      let nearDepth = BLOCKING_SERVER_DEPTH;
      if (near.length > BLOCKING_SERVER_MAX) {
        const direct = plan.args.filter((file) => (detail.depth.get(file) ?? 99) === 0);
        if (direct.length) {
          near = direct;
          nearDepth = 0;
        }
      }
      // The least a blocking run is allowed to be: the always-run guards.
      if (near.length === 0) near = SERVER_ALWAYS.filter((file) => planned.has(file));
      if (near.length === 0) near = [...SERVER_ALWAYS];
      const nearSet = new Set(near);
      const far = plan.args.filter((file) => !nearSet.has(file));
      if (far.length === 0) {
        blocking.push(plan);
        continue;
      }
      blocking.push({
        ...plan,
        selector: TIER_SELECTOR_NEAR,
        args: near,
        reason: `${plan.reason}; ${near.length} ${nearDepth === 0 ? `import a changed file directly (over ${BLOCKING_SERVER_MAX} within ${BLOCKING_SERVER_DEPTH} hop)` : `within ${BLOCKING_SERVER_DEPTH} import hop of the change`} block, ${far.length} run after the release`,
      });
      async.push({
        ...plan,
        selector: TIER_SELECTOR_FAR,
        args: far,
        reason: `${plan.reason}; the ${far.length} further than ${nearDepth} import hop${nearDepth === 1 ? "" : "s"}, after the release`,
      });
      continue;
    }
    blocking.push(plan);
  }
  return {
    tiered: async.length > 0,
    reason:
      async.length > 0
        ? `tiered: ${async.map((plan) => plan.id).join(", ")} run after the release`
        : "nothing to defer: every planned check blocks",
    blocking,
    async,
  };
}

// ---- Release track (Faster releases step 3) ------------------------------------
// A release that changes nothing the phone app is built from skips the x86 and arm64
// builds and the emulator and publishes no new latest.json. The app is built from
// apps/hbots-mobile, the workspace packages it depends on (transitively, through
// "dependencies"), the lockfile and the root toolchain files. A version bump alone
// (apps/hbots-mobile/package.json with only "version" changed, app-version.txt) is
// not an app change. Anything unsure is "full".
const MOBILE_APP = "apps/hbots-mobile/"; // PACKAGE_FILE (verifyStamp) is its package.json
const MOBILE_ROOT_INPUTS = [
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "package.json",
  ".npmrc",
  "tsconfig.base.json",
  "patches/",
];

// Files that never reach the APK: docs, agent notes, unit tests and their fixtures.
// Build config and scripts are not listed: they shape the build, so they count.
const notInTheApp = (file) =>
  /(^|\/)\.claude\//.test(file) ||
  /\.md$/.test(file) ||
  /\.test\.(ts|tsx|mts|js|mjs)$/.test(file) ||
  /(^|\/)(__tests__|__mocks__|testFixtures|fixtures)\//.test(file) ||
  /^apps\/hbots-mobile\/modules\/[^/]+\/android\/src\/test\//.test(file);

function mobilePackageDirs(reader) {
  const byName = new Map();
  for (const file of reader.listFiles("packages")) {
    if (!/^packages\/[^/]+\/package\.json$/.test(file)) continue;
    try {
      const manifest = JSON.parse(reader.read(file) ?? "null");
      if (manifest && typeof manifest === "object")
        byName.set(manifest.name, { dir: file.slice(0, -"package.json".length), manifest });
    } catch {}
  }
  const workspaceDeps = (manifest) =>
    Object.entries({ ...manifest.dependencies, ...manifest.peerDependencies })
      .filter(([, spec]) => String(spec).startsWith("workspace:"))
      .map(([name]) => name);
  let app;
  try {
    app = JSON.parse(reader.read(PACKAGE_FILE) ?? "null");
  } catch {
    return null;
  }
  if (!app || typeof app !== "object") return null;
  const dirs = new Set();
  const todo = workspaceDeps(app);
  while (todo.length) {
    const name = todo.pop();
    const pkg = byName.get(name);
    if (!pkg || dirs.has(pkg.dir)) continue;
    dirs.add(pkg.dir);
    todo.push(...workspaceDeps(pkg.manifest));
  }
  return [...dirs].sort();
}

/**
 * "server-only" or "full" for a live-to-release diff. `reader` reads the release,
 * `baseReader` the live release (to tell a version-only package.json bump).
 * Returns { track, reason, appPaths, packageDirs }.
 */
export function releaseTrack({ changedPaths, reader, baseReader }) {
  const packageDirs = mobilePackageDirs(reader);
  if (packageDirs === null)
    return { track: "full", reason: `cannot read ${PACKAGE_FILE}`, appPaths: [], packageDirs: [] };
  const appPaths = [];
  for (const file of changedPaths) {
    if (notInTheApp(file)) continue;
    if (file === PACKAGE_FILE) {
      const before = baseReader?.read(file);
      const after = reader.read(file);
      if (before != null && after != null && versionOnlyChange(before, after)) continue;
      appPaths.push(file);
    } else if (file.startsWith(MOBILE_APP)) appPaths.push(file);
    else if (packageDirs.some((dir) => file.startsWith(dir))) appPaths.push(file);
    else if (MOBILE_ROOT_INPUTS.some((p) => (p.endsWith("/") ? file.startsWith(p) : file === p)))
      appPaths.push(file);
  }
  return appPaths.length
    ? {
        track: "full",
        reason: `the phone app is built from changed files: ${listed(appPaths)}`,
        appPaths,
        packageDirs,
      }
    : {
        track: "server-only",
        reason: `nothing the phone app is built from changed (apps/hbots-mobile, its ${packageDirs.length} workspace packages, the lockfile and the root toolchain): no APK builds, no emulator, no new latest.json`,
        appPaths,
        packageDirs,
      };
}

/** The plans an evidence file must match: the whole plan, or one tier of it. */
export function plansForTier(scope, tier, { reader }) {
  if (tier === undefined || tier === null || tier === "full") return scope.plans;
  const split = tierPlans(scope, { reader });
  if (tier === "blocking") return split.blocking;
  if (tier === "async") return split.async;
  throw new Error(`unknown tier ${tier}`);
}

const shellArg = (value) =>
  /^[A-Za-z0-9_./:@=+-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;

const fill = (command, plan) =>
  command.includes("{args}")
    ? command.replaceAll(
        "{args}",
        (plan.args ?? []).map(shellArg).join(plan.id === "e2e" ? "," : " "),
      )
    : command;

/**
 * Shell lanes for one plan. A skip has none; a whole check with `concurrent`
 * keeps its shards; a selected server-tests set over 150 files splits into two
 * lanes of named halves, the point where one lane stopped fitting the 5 GiB soft cap.
 */
export function commandsFor(plan, def) {
  if (!def || plan.mode === "skip") return [];
  if (plan.mode === "selected" && !(plan.args?.length > 0))
    throw new Error(`${plan.id}: a selected plan with no args would run nothing`);
  if (plan.mode === "whole" && def.concurrent)
    return def.concurrent.map((lane) => lane.map((command) => fill(command, plan)));
  const commands = def.commands ?? [];
  if (plan.id === "server-tests" && plan.mode === "selected" && plan.args.length > 150) {
    // Two lanes, each with its own named half. No --shard: vitest applies a shard
    // to the files already named, so sharding a half would drop half of it.
    const half = Math.ceil(plan.args.length / 2);
    const lane = (args) => [fill(commands[0], { ...plan, args })];
    return [lane(plan.args.slice(0, half)), lane(plan.args.slice(half))];
  }
  return [commands.map((command) => fill(command, plan))];
}

/**
 * The runner-seal check. Recomputes every plan from the live-to-release diff and
 * refuses any gate whose mode, args, base or changedPaths differ, and any
 * planned check that is not in the evidence exactly once.
 */
export function verifyPlans({ evidence, liveSha, releaseSha, changedPaths, reader }) {
  const problems = [];
  if (!/^[a-f0-9]{40}$/.test(liveSha ?? ""))
    problems.push(
      `cannot verify gate plans: the live release ${liveSha ?? "(missing)"} is not a commit`,
    );
  if (!/^[a-f0-9]{40}$/.test(releaseSha ?? ""))
    problems.push(
      `cannot verify gate plans: the release ${releaseSha ?? "(missing)"} is not a commit`,
    );
  if (problems.length) return problems;
  const scope = planChecks(changedPaths, { reader });
  if (scope.error === "unmapped")
    return [`the live-to-release diff has unmapped paths: ${scope.paths.join(", ")}`];
  const expected = [...scope.changedPaths].sort();
  // Evidence of one tier is checked against that tier of the recomputed plan; a
  // blocking file for a release that may not be tiered (a migration) is refused.
  const tier = evidence?.tier ?? "full";
  if (!["full", "blocking", "async"].includes(tier))
    return [`the evidence names an unknown tier ${tier}`];
  let tierPlansList;
  try {
    if (tier !== "full") {
      const split = tierPlans(scope, { reader });
      if (!split.tiered)
        return [
          `the evidence is the ${tier} tier, but this release is not tiered: ${split.reason}`,
        ];
    }
    tierPlansList = plansForTier(scope, tier, { reader });
  } catch (error) {
    return [`cannot split the gate plan into tiers: ${error.message}`];
  }
  const planScope = { ...scope, plans: tierPlansList };
  const byId = new Map(planScope.plans.map((plan) => [plan.id, plan]));
  const gates = Array.isArray(evidence?.gates) ? evidence.gates : [];
  if (gates.length === 0) problems.push("the evidence has no gates");
  for (const gate of gates) {
    const plan = byId.get(gate?.id);
    if (!plan) {
      problems.push(`gate ${gate?.id ?? "(missing id)"} is not a check in the registry`);
      continue;
    }
    if (gate.mode !== plan.mode)
      problems.push(
        `evidence gate ${gate.id} is ${gate.mode ?? "(missing mode)"}, the recomputed plan is ${plan.mode}`,
      );
    if (gate.baseSha !== liveSha)
      problems.push(
        `gate ${gate.id} claims base ${gate.baseSha ?? "(missing)"}, live is ${liveSha}`,
      );
    const claimed = Array.isArray(gate.changedPaths) ? [...gate.changedPaths].sort() : [];
    if (
      claimed.length !== expected.length ||
      claimed.some((file, index) => file !== expected[index])
    )
      problems.push(`gate ${gate.id} changedPaths differ from the live-to-release diff`);
    if (plan.mode === "deferred" && gate.deferredMode !== plan.deferredMode)
      problems.push(
        `deferred gate ${gate.id} names ${gate.deferredMode ?? "(missing)"}, the recomputed plan defers ${plan.deferredMode}`,
      );
    if (plan.mode === "selected" && gate.selector !== plan.selector)
      problems.push(
        `gate ${gate.id} selector ${gate.selector ?? "(missing)"} is not ${plan.selector}`,
      );
    if (plan.mode !== "skip" && plan.args) {
      const args = Array.isArray(gate.args) ? gate.args : null;
      if (
        !args ||
        args.length !== plan.args.length ||
        args.some((arg, index) => arg !== plan.args[index])
      )
        problems.push(`gate ${gate.id} args differ from the recomputed plan`);
      // The journeys that ran are the journeys that were planned.
      // A missing or non-list `journeys` is as wrong as a different list.
      if (gate.id === "e2e") {
        const ran = Array.isArray(gate.journeys)
          ? gate.journeys.map((journey) => journey?.id).sort()
          : null;
        const planned = [...plan.args].sort();
        if (!ran)
          problems.push(
            `gate e2e has no journeys list; gate e2e journeys differ from the planned journeys`,
          );
        else if (ran.length !== planned.length || ran.some((id, index) => id !== planned[index]))
          problems.push(`gate e2e journeys differ from the planned journeys`);
      }
    }
  }
  // Exactly one evidence gate per planned check: a gate left out or repeated is
  // a refusal, whatever mode the plan gave it.
  const count = new Map();
  for (const gate of gates) count.set(gate?.id, (count.get(gate?.id) ?? 0) + 1);
  for (const plan of planScope.plans) {
    const seen = count.get(plan.id) ?? 0;
    if (seen === 0)
      problems.push(`gate ${plan.id} is planned ${plan.mode} but missing from the evidence`);
    else if (seen > 1) problems.push(`gate ${plan.id} appears ${seen} times in the evidence`);
  }
  return problems;
}

const gitOut = (repo, args) =>
  NodeChildProcess.execFileSync("git", ["-C", repo, ...args], {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
const gitHas = (repo, rev, path) =>
  NodeChildProcess.spawnSync("git", ["-C", repo, "cat-file", "-e", `${rev}:${path}`]).status === 0;
const gitFile = (repo, rev, path) =>
  gitHas(repo, rev, path) ? gitOut(repo, ["show", `${rev}:${path}`]) : null;

function forkLineCounts(repo, from, to) {
  const counts = new Map();
  const fields = gitOut(repo, [
    "diff",
    "--no-renames",
    "--numstat",
    "-z",
    from,
    to,
    "--",
    ...FORK_TEST_ROOTS,
  ]).split("\0");
  for (const field of fields) {
    const [added, deleted, ...path] = field.split("\t");
    if (path.length === 0) continue;
    counts.set(path.join("\t"), { added: Number(added) || 0, deleted: Number(deleted) || 0 });
  }
  return counts;
}

/**
 * The test-line budget of one change: a list of `{ base, head }` diffs summed
 * together. Returns the judged change, the problems that make it fail whatever
 * its size, and the lines to print.
 */
export function budgetOfChange(repo, { id, steps }) {
  const net = new Map();
  const code = { added: 0, deleted: 0 };
  const problems = [];
  const rows = [];
  let limit;
  let enforce;
  for (const { base, head } of steps) {
    for (const [path, { added, deleted }] of forkLineCounts(repo, base, head)) {
      if (isForkTest(path)) net.set(path, (net.get(path) ?? 0) + added - deleted);
      else {
        code.added += added;
        code.deleted += deleted;
      }
    }
    const found = newAllowances(
      gitFile(repo, base, ALLOWANCE_FILE),
      gitFile(repo, head, ALLOWANCE_FILE),
      { exists: (path) => gitHas(repo, head, path) },
    );
    limit ??= found.limit;
    enforce ??= found.enforce;
    rows.push(...found.rows);
    problems.push(...found.problems);
  }
  const result = judgeChange({
    id,
    deltas: [...net]
      .filter(([, lines]) => lines !== 0)
      .map(([path, lines]) => ({ path, net: lines })),
    limit,
    allowance: rows.sort((a, b) => b.lines - a.lines)[0],
    code,
  });
  const lines = [
    ...problems.map((problem) => `FAIL test budget: ${problem}`),
    ...budgetLines(result),
  ];
  const report = {
    result,
    problems,
    enforce,
    failed: problems.length > 0 || isFailing(result),
    lines,
  };
  if (report.failed && !enforce) lines.push(REPORT_MODE_LINE);
  return { ...report, blocks: report.failed && enforce };
}

/** Whether the allowance file at `rev` turns the guard on. A file that cannot be read is report mode. */
export function guardEnforced(repo, rev) {
  try {
    return JSON.parse(gitFile(repo, rev, ALLOWANCE_FILE) ?? "{}").enforce === true;
  } catch {
    return false;
  }
}

/** The gates this change runs: the base's own, plus the gates the change edited, added or removed. */
export const gateDefsOfChange = (repo, base, head) =>
  gateDefsFromBase({
    baseSource: gitFile(repo, base, GATES_FILE),
    headSource: gitFile(repo, head, GATES_FILE),
  });

const COMMIT_FIELDS = 4;

/** Git refuses a NUL byte in a commit message, so NUL is the one separator a message cannot hold. */
function commitsOf(repo, base, head) {
  const fields = gitOut(repo, [
    "log",
    "-z",
    "--format=%H%x00%P%x00%s%x00%b",
    `${base}..${head}`,
  ]).split("\0");
  if (fields.at(-1) === "") fields.pop();
  if (fields.length % COMMIT_FIELDS !== 0)
    throw new Error(`git log gave ${fields.length} fields, not a multiple of ${COMMIT_FIELDS}`);
  const records = Array.from({ length: fields.length / COMMIT_FIELDS }, (_, index) =>
    fields.slice(index * COMMIT_FIELDS, (index + 1) * COMMIT_FIELDS),
  );
  return records.map(([sha, parents, subject, body]) => {
    const paths = RELEASE_SUBJECT.test(subject)
      ? gitOut(repo, ["diff-tree", "--no-commit-id", "--name-only", "-r", sha])
          .split("\n")
          .filter(Boolean)
      : [];
    return {
      sha,
      parents: parents.split(" ").filter(Boolean).length,
      subject,
      body,
      paths,
      packageVersionOnly:
        paths.includes(PACKAGE_FILE) &&
        versionOnlyChange(gitFile(repo, `${sha}^`, PACKAGE_FILE), gitFile(repo, sha, PACKAGE_FILE)),
    };
  });
}

/**
 * The verification stamps of the commits in `base..head`, judged by the mode file at
 * `base`. A crash while reading commits is a warning unless that mode is enforce.
 */
export function stampOfRange(repo, base, head) {
  const mode = readMode(gitFile(repo, base, STAMP_MODE_FILE));
  const judged = (commits) => {
    const result = judgeStamps({ mode, commits });
    return { ...result, lines: stampLines(result) };
  };
  if (mode.mode === "off") return judged([]);
  try {
    return judged(commitsOf(repo, base, head));
  } catch (error) {
    if (mode.mode === "enforce") throw error;
    return {
      ...judged([]),
      lines: [
        `WARNING: verify stamp could not read the commits: ${error.message.split("\n")[0]}. Observe mode, so it does not block.`,
      ],
    };
  }
}

const mergeLabel = (repo, sha) =>
  /^Merge (?:remote-tracking )?branch '([^']+)'/.exec(
    gitOut(repo, ["log", "-1", "--format=%s", sha]),
  )?.[1] ?? `merge ${sha.slice(0, 10)}`;

/**
 * The budget of every change a release carries. Each merge on the first-parent
 * line is one change, measured from where its branch left trunk. A merge of trunk
 * into a branch is skipped, and the commits made straight on the line are one more change.
 */
export function budgetOfRelease(repo, liveSha, releaseSha) {
  const changes = [];
  const direct = [];
  const log = gitOut(repo, [
    "rev-list",
    "--first-parent",
    "--parents",
    `${liveSha}..${releaseSha}`,
  ]);
  for (const line of log.split("\n").filter(Boolean)) {
    const [sha, first, ...others] = line.split(" ");
    if (!first) continue;
    if (others.length === 0) direct.unshift({ base: first, head: sha });
    else if (others.length > 1)
      changes.push({ id: mergeLabel(repo, sha), steps: [{ base: first, head: sha }] });
    else if (
      NodeChildProcess.spawnSync("git", [
        "-C",
        repo,
        "merge-base",
        "--is-ancestor",
        others[0],
        liveSha,
      ]).status !== 0
    )
      changes.push({
        id: mergeLabel(repo, sha),
        steps: [{ base: gitOut(repo, ["merge-base", first, others[0]]).trim(), head: others[0] }],
      });
  }
  if (direct.length) changes.push({ id: "commits made on the release line", steps: direct });
  const reports = changes.map((change) => budgetOfChange(repo, change));
  return {
    reports,
    lines: reports.flatMap((report) => report.lines),
    problems: reports
      .filter((report) => report.blocks)
      .flatMap((report) =>
        report.lines.filter((line) => line.startsWith("FAIL")).map((line) => line.slice(5)),
      ),
    warnings: reports
      .filter((report) => report.failed && !report.enforce)
      .flatMap((report) => report.lines),
  };
}

const invokedDirectly = () => {
  try {
    return NodePath.resolve(NodeProcess.argv[1] ?? "") === NodeURL.fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
};

function parseCli(argv) {
  const out = { positional: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--commands" || arg === "--json") out[arg.slice(2)] = true;
    else if (arg === "--base" || arg === "--head" || arg === "--repo" || arg === "--gates-json")
      out[arg.slice(2)] = argv[(index += 1)];
    else if (arg.startsWith("--")) throw new Error(`unknown option ${arg}`);
    else out.positional.push(arg);
  }
  if (!out.base && out.positional[0]) out.base = out.positional[0];
  if (!out.head && out.positional[1]) out.head = out.positional[1];
  if (!out.repo && out.positional[2]) out.repo = out.positional[2];
  return out;
}

function printPlan(scope, toError = false) {
  const log = toError ? console.error : console.log;
  log(`gate scope: ${scope.summary}`);
  for (const plan of scope.plans) {
    const args = plan.mode === "selected" ? ` [${plan.args.length}]` : "";
    log(`  ${plan.id}: ${plan.mode}${args} (${plan.reason})`);
  }
  for (const file of scope.notRun ?? []) log(`not run by any gate: ${file}`);
}

if (invokedDirectly()) {
  let options;
  try {
    options = parseCli(NodeProcess.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    NodeProcess.exit(2);
  }
  if (!options.base || !options.head) {
    console.error(
      "Usage: node gateScope.mjs --base <rev> --head <rev> [--repo DIR] [--gates-json FILE] [--commands|--json]",
    );
    NodeProcess.exit(2);
  }
  const repo = options.repo ?? ".";
  const git = (...args) =>
    NodeChildProcess.execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  try {
    const baseSha = git("rev-parse", "--verify", `${options.base}^{commit}`);
    const headSha = git("rev-parse", "--verify", `${options.head}^{commit}`);
    // A branch that trunk has moved past is planned from where it left trunk, so
    // trunk's newer changes do not count as the branch's own.
    const mergeBase = git("merge-base", baseSha, headSha);
    const changedPaths = git("diff", "--no-renames", "--name-only", "-z", mergeBase, headSha)
      .split("\0")
      .filter(Boolean);
    const reader = gitReader(repo, headSha);
    const scope = planChecks(changedPaths, { reader });
    if (scope.error === "unmapped") {
      console.error(
        `FAIL: unmapped path${scope.paths.length === 1 ? "" : "s"} ${scope.paths.join(", ")}. Add it to a CHECKS row, NO_CHECK or TOOLCHAIN in scripts/personal/linux/hbots-release/lib/gateScope.mjs.`,
      );
      NodeProcess.exit(2);
    }
    const branch =
      options.head === "HEAD" ? git("rev-parse", "--abbrev-ref", "HEAD") : options.head;
    let budget;
    try {
      budget = budgetOfChange(repo, {
        id: branch === "HEAD" ? headSha.slice(0, 10) : branch,
        steps: [{ base: mergeBase, head: headSha }],
      });
    } catch (error) {
      if (guardEnforced(repo, mergeBase)) throw error;
      console.error(
        `WARNING: the test budget guard crashed and could not check this change: ${error.message.split("\n")[0]}. Report mode, so it does not block.`,
      );
      budget = { result: null, problems: [], failed: false, blocks: false, lines: [] };
    }
    const result = { baseSha: mergeBase, requestedBase: baseSha, headSha, ...scope };
    const stamp = stampOfRange(repo, mergeBase, headSha);
    const fromBase = options["gates-json"] === undefined;
    let gates = { defs: undefined, changes: [], problems: [] };
    if (fromBase) {
      try {
        gates = gateDefsOfChange(repo, mergeBase, headSha);
      } catch (error) {
        if (options.commands) throw error;
      }
    }
    const gateLines = [
      ...gateChanges(gates.changes),
      ...gates.problems.map((problem) => `WARNING: ${problem}; the base commands run`),
    ];
    if (options.json) {
      console.log(
        JSON.stringify(
          {
            ...result,
            budget: { ...budget.result, problems: budget.problems, enforce: budget.enforce },
            gateChanges: gates.changes,
            stamp: { ...stamp, unstamped: stamp.unstamped.map((commit) => commit.sha) },
          },
          null,
          2,
        ),
      );
    } else if (options.commands) {
      printPlan(result, true);
      for (const line of budget.lines) console.error(line);
      for (const line of gateLines) console.error(line);
      for (const line of stamp.lines) console.error(line);
      const defs = fromBase
        ? gates.defs
        : JSON.parse(NodeFS.readFileSync(options["gates-json"], "utf8"));
      for (const plan of result.plans) {
        if (plan.mode === "skip" || plan.id === "e2e") continue;
        const def = defs.find((entry) => entry.id === plan.id);
        if (!def) continue;
        const cwd = def.cwd ?? ".";
        for (const lane of commandsFor(plan, def))
          for (const command of lane)
            console.log(cwd === "." ? command : `cd ${cwd} && ${command}`);
      }
    } else {
      printPlan(result);
      for (const line of budget.lines) (budget.failed ? console.error : console.log)(line);
      for (const line of gateLines) console.log(line);
      for (const line of stamp.lines) (stamp.blocks ? console.error : console.log)(line);
    }
    if (budget.blocks || stamp.blocks) NodeProcess.exit(2);
  } catch (error) {
    console.error(`FAIL: ${error.message}`);
    NodeProcess.exit(2);
  }
}

export { fsReader, gitReader };
