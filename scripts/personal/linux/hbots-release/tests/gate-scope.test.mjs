// The gate-scope registry, the per-check planner and the seal's plan check. Run with node --test.
import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeChildProcess from "node:child_process";
import { CHECKS, classifyPath, commandsFor, planChecks } from "../lib/gateScope.mjs";
import { fsReader, gitReader } from "../lib/serverTestSelect.mjs";
import { planEvidenceProblems } from "../lib/seal.mjs";
import { cachedReader } from "./plannerReplay.mjs";

const ROOT = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
const REPO = NodePath.resolve(ROOT, "../../../..");
const SCRATCH = NodePath.join(REPO, ".tmp");
NodeFS.mkdirSync(SCRATCH, { recursive: true });
const GATES_JSON = NodePath.join(REPO, "scripts/personal/node/gates-linux.scoped.json");

// The checkout read once, with one import graph, for the plans over the real tree.
const TREE = cachedReader(fsReader(REPO));

const git = (repo, ...args) => {
  const result = NodeChildProcess.spawnSync("git", ["-C", repo, ...args], {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  NodeAssert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
};

const running = (scope) =>
  scope.plans.filter((plan) => plan.mode !== "skip").map((plan) => plan.id);
const planOf = (scope, id) => scope.plans.find((plan) => plan.id === id);

const commit = (repo, message) => {
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", message);
  return git(repo, "rev-parse", "HEAD");
};

function fixture() {
  const dir = NodeFS.mkdtempSync(NodePath.join(SCRATCH, "gate-scope-"));
  const repo = NodePath.join(dir, "repo");
  const releases = NodePath.join(dir, "releases");
  const lib = NodePath.join(repo, "scripts/personal/linux/hbots-release/lib");
  NodeFS.mkdirSync(NodePath.join(repo, "apps/server/src/personal/push"), { recursive: true });
  NodeFS.mkdirSync(lib, { recursive: true });
  NodeFS.mkdirSync(releases, { recursive: true });
  for (const file of ["gateScope.mjs", "serverTestSelect.mjs"])
    NodeFS.copyFileSync(NodePath.join(ROOT, "lib", file), NodePath.join(lib, file));
  git(repo, "init", "-q");
  git(repo, "config", "user.name", "Fixture");
  git(repo, "config", "user.email", "fixture@example.invalid");
  NodeFS.writeFileSync(
    NodePath.join(repo, "apps/server/src/personal/push/PersonalPushService.ts"),
    "export const push = 1;\n",
  );
  NodeFS.writeFileSync(
    NodePath.join(repo, "apps/server/src/personal/push/PersonalPushService.test.ts"),
    'import * as Push from "./PersonalPushService.ts";\nPush.push;\n',
  );
  NodeFS.mkdirSync(NodePath.join(repo, "scripts/personal/node"), { recursive: true });
  NodeFS.copyFileSync(
    GATES_JSON,
    NodePath.join(repo, "scripts/personal/node/gates-linux.scoped.json"),
  );
  const base = commit(repo, "baseline");
  NodeFS.writeFileSync(
    NodePath.join(repo, "apps/server/src/personal/push/PersonalPushService.ts"),
    "export const push = 2;\n",
  );
  const head = commit(repo, "push change");
  NodeFS.writeFileSync(NodePath.join(releases, "current.txt"), `${base}\n`);
  return { dir, repo, releases, base, head };
}

const withFixture = (body) => {
  const f = fixture();
  try {
    body(f);
  } finally {
    NodeFS.rmSync(f.dir, { recursive: true, force: true });
  }
};

const CORE = [
  "bots-list-chat",
  "new-chat-named",
  "delegate-task",
  "chats-search",
  "long-press-reply",
  "continue-chat",
  "revoked-session",
];
const RESILIENCE = [
  "offline-queue",
  "offline-network",
  "cold-load-drop",
  "offline-screens",
  "stale-deploy",
];
// A server change runs the core journeys and the resilience ones.
const ALL_JOURNEYS = [...CORE, ...RESILIENCE];

// The evidence a push-service change must carry: server-tests selected, server-tsc
// whole, e2e with the core journeys. `omit` drops a gate, `patch` edits one.
const selectedEvidence = ({ base, paths, args, omit = [], patch = {} }) => {
  const common = { baseSha: base, changedPaths: paths, reason: "inputs changed" };
  const gates = [
    {
      id: "server-tests",
      kind: "vitest",
      mode: "selected",
      selector: "serverTests@1",
      ...common,
      args,
    },
    {
      id: "server-tsc",
      kind: "tsc",
      mode: "whole",
      ...common,
    },
    {
      id: "e2e",
      kind: "e2e",
      mode: "selected",
      selector: "e2eJourneys@1",
      ...common,
      args: ALL_JOURNEYS,
      journeys: ALL_JOURNEYS.map((id) => ({ id, ok: true })),
    },
    ...Object.keys(CHECKS)
      .filter((id) => !["server-tests", "server-tsc", "e2e"].includes(id))
      .map((id) => ({ id, kind: "node", mode: "skip", ...common })),
  ]
    .filter((gate) => !omit.includes(gate.id))
    .map((gate) => ({ ...gate, ...patch[gate.id] }));
  return { gates };
};

NodeTest.test("every tracked path classifies", () => {
  const paths = git(REPO, "ls-files", "-z").split("\0").filter(Boolean);
  const unmapped = paths.filter((file) => classifyPath(file).kind === "unmapped");
  NodeAssert.deepEqual(unmapped, []);
  const gateIds = JSON.parse(NodeFS.readFileSync(GATES_JSON, "utf8")).map((gate) => gate.id);
  for (const id of Object.keys(CHECKS)) NodeAssert.ok(gateIds.includes(id), id);
});

NodeTest.test(
  "the 1.67.20 replay selects 47 server tests, 42 by imports and 5 by a literal mention",
  () => {
    const base = "d8a0c8f571267663ea5995d82240699ee6e557d9";
    const head = "a72547da6f6c7ecf7e1ee6a07aa68ac5430370aa";
    const paths = git(REPO, "diff", "--no-renames", "--name-only", base, head)
      .split("\n")
      .filter(Boolean);
    // The plan for an old diff is replayed against the current tree, the way a
    // dry run plans a new release from the checkout that holds it.
    const scope = planChecks(paths, { reader: gitReader(REPO, git(REPO, "rev-parse", "HEAD")) });
    const plan = planOf(scope, "server-tests");
    NodeAssert.equal(plan.mode, "selected");
    // 28 by the import graph (since 1.67.70 the laptop health tests and the goal keeper's
    // import PersonalPushService or quietHours, which the 1.67.20 diff changed: 21 before;
    // since 1.67.72 src/personal/socketFrames.integration.test.ts builds the whole server.ts;
    // by 1.67.85 PersonalToolRegistrations.test.ts and PersonalBotService.test.ts reach it
    // through their imports too, neither naming a changed path; since the 1.68.0 upstream
    // merge the workflow toolkit handlers, the v2 runtime layer and the provider adapter
    // infrastructure tests do as well; since phase 3 step 2 (1.68.3) the personal-bot MCP
    // tests moved out of upstream's McpHttpServer.test.ts into
    // src/personal/__tests__/mcp/McpHttpServer.test.ts, whose imports reach it; since the
    // 6303 upstream merge (1.68.4) six MCP and orchestration tests build their layers from
    // testkit/McpToolkitSupport.ts, whose imports reach it too; since src/peer/handoff is a gate
    // folder (after 1.68.15) ThreadHandoff.test.ts reaches it as well; since 1.68.18 the saved-rules
    // turn test and the two session prewarm tests do too);
    // reviewPrompts.ts names scripts/personal/app-version.txt,
    // so the two claudeCodeReview tests that import it ride along since D5; since N2
    // two tests that spawn or read a server entry (CodexManagedRuntime, PersonalBrowser)
    // are reached through the entry's own imports. 063_DropUnusedV1Projections.test.ts
    // names the release tools' lib folder to read dbcheck.mjs, so it is the fifth
    // literal mention.
    NodeAssert.equal(plan.args.length, 47);
    NodeAssert.ok(plan.args.includes("src/personal/serverMemoryTurn.test.ts"));
    NodeAssert.ok(plan.args.includes("src/peer/handoff/ThreadHandoff.test.ts"));
    NodeAssert.ok(plan.args.includes("src/orchestration-v2/UsageLimitRecoveryWorker.test.ts"));
    NodeAssert.ok(plan.args.includes("src/personal/__tests__/mcp/McpHttpServer.test.ts"));
    NodeAssert.ok(plan.args.includes("src/personal/PersonalToolRegistrations.test.ts"));
    NodeAssert.ok(plan.args.includes("src/personal/PersonalBotService.test.ts"));
    NodeAssert.ok(plan.args.includes("src/personal/projects/PersonalGoalKeeper.test.ts"));
    NodeAssert.ok(plan.args.includes("src/personal/socketFrames.integration.test.ts"));
    NodeAssert.ok(
      plan.args.includes("src/persistence/Migrations/063_DropUnusedV1Projections.test.ts"),
    );
    NodeAssert.ok(plan.args.includes("src/personal/claudeCodeReview/quietHours.test.ts"));
    NodeAssert.ok(plan.args.includes("src/personal/push/PersonalPushService.test.ts"));
    NodeAssert.ok(!plan.args.includes("src/persistence/sqliteCheckpointWorker.test.ts"));
  },
);

// 1.68.15 shipped a new HandoffScratch.test.ts that no gate ran.
NodeTest.test("a hand-over archive change runs every test that unpacks one", () => {
  const scope = planChecks(["apps/server/src/peer/handoff/HandoffScratch.ts"], {
    reader: TREE,
  });
  const { args } = planOf(scope, "server-tests");
  for (const name of ["HandoffScratch", "HandoffImport", "ThreadHandoff"])
    NodeAssert.ok(args.includes(`src/peer/handoff/${name}.test.ts`), name);
  const own = "apps/server/src/peer/handoff/HandoffScratch.test.ts";
  NodeAssert.deepEqual(planChecks([own], { reader: TREE }).notRun, []);
});

NodeTest.test("a version-bump-only diff runs only hbots-mobile", () => {
  const scope = planChecks(["scripts/personal/app-version.txt", "apps/hbots-mobile/package.json"], {
    reader: TREE,
  });
  NodeAssert.deepEqual(running(scope), ["hbots-mobile"]);
  NodeAssert.equal(planOf(scope, "hbots-mobile").mode, "whole");
});

NodeTest.test("a release-tools diff runs only release-tools", () => {
  const scope = planChecks(["scripts/personal/linux/hbots-release/lib/gateScope.mjs"], {
    reader: TREE,
  });
  NodeAssert.deepEqual(running(scope), ["release-tools"]);
  const plan = planOf(scope, "release-tools");
  NodeAssert.equal(plan.mode, "selected");
  NodeAssert.ok(
    plan.args.includes("scripts/personal/linux/hbots-release/tests/gate-scope.test.mjs"),
  );
});

NodeTest.test("a literal path change selects its reader test", () => {
  const scope = planChecks(["apps/server/scripts/acp-mock-agent.ts"], {
    reader: TREE,
  });
  const plan = planOf(scope, "server-tests");
  NodeAssert.equal(plan.mode, "selected");
  NodeAssert.ok(plan.args.includes("src/provider/acp/AcpJsonRpcConnection.test.ts"));
});

NodeTest.test("a Kotlin module change selects that module and its dependents", () => {
  const scope = planChecks(
    [
      "apps/hbots-mobile/modules/hbots-updater/android/src/main/java/expo/modules/hbotsupdater/UpdateWorker.kt",
    ],
    { reader: TREE },
  );
  const plan = planOf(scope, "hbots-mobile-kotlin");
  NodeAssert.equal(plan.mode, "selected");
  NodeAssert.deepEqual([...plan.args].sort(), [
    ":hbots-notify:testDebugUnitTest",
    ":hbots-updater:testDebugUnitTest",
  ]);
  const whole = planOf(planChecks(["package.json"], { reader: TREE }), "hbots-mobile-kotlin");
  NodeAssert.equal(whole.mode, "whole");
  NodeAssert.ok(whole.args.includes(":hbots-camera:testDebugUnitTest"));
  NodeAssert.ok(whole.args.includes(":hbots-pageview:testDebugUnitTest"));
});

NodeTest.test("an unmapped path stops the plan", () => {
  const scope = planChecks(["brand-new-area/file.ts"], { reader: TREE });
  NodeAssert.equal(scope.error, "unmapped");
  NodeAssert.deepEqual(scope.paths, ["brand-new-area/file.ts"]);
});

NodeTest.test("the seal refuses evidence whose args differ from the recomputed plan", () => {
  withFixture((f) => {
    const cfg = { currentTxt: NodePath.join(f.releases, "current.txt") };
    const paths = ["apps/server/src/personal/push/PersonalPushService.ts"];
    const a = { "repo-root": f.repo, release: f.head };
    const good = selectedEvidence({
      base: f.base,
      paths,
      args: ["src/personal/push/PersonalPushService.test.ts"],
    });
    NodeAssert.deepEqual(planEvidenceProblems(cfg, a, good), []);
    const wrong = selectedEvidence({
      base: f.base,
      paths,
      args: ["src/persistence/other.test.ts"],
    });
    NodeAssert.match(
      planEvidenceProblems(cfg, a, wrong).join(" "),
      /args differ from the recomputed plan/,
    );
  });
});

NodeTest.test("the seal refuses a selected gate whose base is not live", () => {
  withFixture((f) => {
    const cfg = { currentTxt: NodePath.join(f.releases, "current.txt") };
    const paths = ["apps/server/src/personal/push/PersonalPushService.ts"];
    const evidence = selectedEvidence({
      base: "f".repeat(40),
      paths,
      args: ["src/personal/push/PersonalPushService.test.ts"],
    });
    const problems = planEvidenceProblems(cfg, { "repo-root": f.repo, release: f.head }, evidence);
    NodeAssert.match(problems.join(" "), /claims base .* live is/);
  });
});

NodeTest.test("release tooling beside scripts/personal maps to release-tools", () => {
  for (const file of [
    "scripts/personal/sqlite-check.cjs",
    "scripts/personal/sqlite-snapshot.cjs",
    "scripts/personal/idle-classification-16654.mjs",
    "scripts/personal/copy-externals.mjs",
    "scripts/personal/migration-check.cjs",
  ]) {
    NodeAssert.deepEqual(classifyPath(file).checks, ["release-tools"], file);
  }
});

NodeTest.test("a new folder under scripts/personal is unmapped, upstream scripts are not", () => {
  NodeAssert.equal(classifyPath("scripts/personal/brand-new/run.mjs").kind, "unmapped");
  NodeAssert.equal(classifyPath("scripts/personal/brand-new.mjs").kind, "unmapped");
  NodeAssert.equal(classifyPath("scripts/test-cached.ts").kind, "none");
  NodeAssert.equal(classifyPath("scripts/scenarios/t3.ts").kind, "none");
  NodeAssert.equal(classifyPath("scripts/personal/backup.ps1").kind, "none");
  NodeAssert.equal(classifyPath("scripts/personal/perf/skill/x.md").kind, "none");
});

const pushCase = (body) =>
  withFixture((f) => {
    const cfg = { currentTxt: NodePath.join(f.releases, "current.txt") };
    const paths = ["apps/server/src/personal/push/PersonalPushService.ts"];
    const a = { "repo-root": f.repo, release: f.head };
    const args = ["src/personal/push/PersonalPushService.test.ts"];
    body({
      f,
      cfg,
      a,
      args,
      evidence: (extra = {}) => selectedEvidence({ base: f.base, paths, args, ...extra }),
    });
  });

NodeTest.test("the seal accepts the full evidence for a push-service change", () => {
  pushCase(({ cfg, a, evidence }) =>
    NodeAssert.deepEqual(planEvidenceProblems(cfg, a, evidence()), []),
  );
});

NodeTest.test("the seal refuses evidence that leaves out a planned gate", () => {
  pushCase(({ cfg, a, evidence }) => {
    NodeAssert.match(
      planEvidenceProblems(cfg, a, evidence({ omit: ["server-tsc"] })).join(" "),
      /server-tsc is planned whole but missing/,
    );
    NodeAssert.match(
      planEvidenceProblems(cfg, a, evidence({ omit: ["server-tests"] })).join(" "),
      /server-tests is planned selected but missing/,
    );
  });
});

NodeTest.test("the seal refuses evidence that leaves out a planned skip or repeats a gate", () => {
  pushCase(({ cfg, a, evidence }) => {
    NodeAssert.match(
      planEvidenceProblems(cfg, a, evidence({ omit: ["hbots-mobile", "release-tools"] })).join(" "),
      /hbots-mobile is planned skip but missing[^]*release-tools is planned skip but missing/,
    );
    const twice = evidence();
    twice.gates.push({ ...twice.gates[0] });
    NodeAssert.match(planEvidenceProblems(cfg, a, twice).join(" "), /server-tests appears 2 times/);
  });
});

NodeTest.test("the seal refuses a skip claimed for a gate the plan runs", () => {
  pushCase(({ cfg, a, evidence }) => {
    const forged = evidence({
      patch: { "server-tests": { mode: "skip", args: undefined, selector: undefined } },
    });
    NodeAssert.match(
      planEvidenceProblems(cfg, a, forged).join(" "),
      /server-tests is skip, the recomputed plan is selected/,
    );
  });
});

NodeTest.test("the seal refuses e2e journeys that differ from the planned ones", () => {
  pushCase(({ cfg, a, evidence }) => {
    const few = ALL_JOURNEYS.slice(0, 5);
    const forged = evidence({
      patch: { e2e: { journeys: few.map((id) => ({ id, ok: true })) } },
    });
    NodeAssert.match(
      planEvidenceProblems(cfg, a, forged).join(" "),
      /e2e journeys differ from the planned journeys/,
    );
  });
});

NodeTest.test(
  "the seal refuses an e2e gate with no journeys list or one that is not a list",
  () => {
    pushCase(({ cfg, a, evidence }) => {
      for (const patch of [{ journeys: undefined }, { journeys: "all" }, { journeys: null }]) {
        const forged = evidence({ patch: { e2e: patch } });
        NodeAssert.match(
          planEvidenceProblems(cfg, a, forged).join(" "),
          /e2e journeys differ from the planned journeys|e2e gate has no journeys list/,
          JSON.stringify(patch),
        );
      }
      NodeAssert.deepEqual(planEvidenceProblems(cfg, a, evidence()), []);
    });
  },
);

NodeTest.test("the seal refuses a whole gate whose recorded args differ", () => {
  withFixture((f) => {
    const cfg = { currentTxt: NodePath.join(f.releases, "current.txt") };
    fixtureToolchainEdit(f);
    const a = { "repo-root": f.repo, release: f.head2 };
    const reader = gitReader(f.repo, f.head2);
    const paths = git(f.repo, "diff", "--no-renames", "--name-only", f.base, f.head2)
      .split("\n")
      .filter(Boolean);
    const scope = planChecks(paths, { reader });
    const gates = scope.plans.map((plan) => ({
      id: plan.id,
      mode: "whole",
      reason: "toolchain",
      baseSha: f.base,
      changedPaths: paths,
      ...(plan.args ? { args: plan.args } : {}),
      ...(plan.id === "e2e" ? { journeys: plan.args.map((id) => ({ id, ok: true })) } : {}),
    }));
    NodeAssert.deepEqual(planEvidenceProblems(cfg, a, { gates }), []);
    const forged = gates.map((gate) =>
      gate.id === "server-tests" ? { ...gate, args: ["src/personal"] } : gate,
    );
    NodeAssert.match(
      planEvidenceProblems(cfg, a, { gates: forged }).join(" "),
      /server-tests args differ from the recomputed plan/,
    );
  });
});

function fixtureToolchainEdit(f) {
  NodeFS.writeFileSync(NodePath.join(f.repo, "package.json"), '{"name":"x"}\n');
  f.head2 = commit(f.repo, "toolchain");
  git(f.repo, "reset", "-q", "--hard", f.head2);
}

const CLI = NodePath.join(ROOT, "lib/gateScope.mjs");
const cli = (repo, ...args) =>
  NodeChildProcess.spawnSync(process.execPath, [CLI, "--repo", repo, ...args], {
    encoding: "utf8",
  });

NodeTest.test(
  "the builder command plans from the merge base and uses the gate commands at the merge base",
  () => {
    withFixture((f) => {
      // trunk moves on after the branch point: a change the branch never made.
      git(f.repo, "branch", "feature", f.head);
      git(f.repo, "checkout", "-q", "-b", "trunk", f.base);
      NodeFS.mkdirSync(NodePath.join(f.repo, "apps/web"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(f.repo, "apps/web/other.ts"), "export const other = 1;\n");
      commit(f.repo, "trunk moves on");
      const json = cli(f.repo, "--base", "trunk", "--head", "feature", "--json");
      NodeAssert.equal(json.status, 0, json.stderr);
      const result = JSON.parse(json.stdout);
      NodeAssert.deepEqual(result.changedPaths, [
        "apps/server/src/personal/push/PersonalPushService.ts",
      ]);
      NodeAssert.equal(result.baseSha, f.base);
      const lines = cli(f.repo, "--base", "trunk", "--head", "feature", "--commands");
      NodeAssert.equal(lines.status, 0, lines.stderr);
      NodeAssert.match(
        lines.stdout,
        /server-test-lane\.mjs all src\/personal\/push\/PersonalPushService\.test\.ts/,
      );
      NodeAssert.doesNotMatch(lines.stdout, /e2e-smoke/);
    });
  },
);

// Files a lane would run: every .test.ts token of its command, after the --shard
// flag is applied the way vitest applies it (round robin over the file list).
const lanesRun = (lanes) =>
  lanes.map((lane) => {
    const command = lane[0];
    const files = command.split(/\s+/).filter((token) => token.endsWith(".test.ts"));
    const shard = /--shard=(\d+)\/(\d+)/.exec(command);
    if (!shard) return files;
    const [index, count] = [Number(shard[1]), Number(shard[2])];
    return files.filter((_, at) => at % count === index - 1);
  });

NodeTest.test("a selected server set over 150 files runs every file in some lane", () => {
  const defs = JSON.parse(NodeFS.readFileSync(GATES_JSON, "utf8"));
  const def = defs.find((entry) => entry.id === "server-tests");
  const args = Array.from({ length: 389 }, (_, i) => `src/personal/gen/file${i}.test.ts`);
  const lanes = commandsFor({ id: "server-tests", mode: "selected", args }, def);
  NodeAssert.equal(lanes.length, 2);
  const ran = new Set(lanesRun(lanes).flat());
  for (const file of args) NodeAssert.ok(ran.has(file), `${file} never runs`);
  NodeAssert.ok(!lanes.flat().some((command) => command.includes("--shard")));
  const small = commandsFor(
    { id: "server-tests", mode: "selected", args: args.slice(0, 100) },
    def,
  );
  NodeAssert.equal(small.length, 1);
  NodeAssert.equal(new Set(lanesRun(small).flat()).size >= 100, true);
});

NodeTest.test("a path a gate reads by name still runs the checks of its own area", () => {
  for (const file of ["apps/hbots-mobile/src/pairing.ts", "apps/hbots-mobile/src/dpop.ts"]) {
    const scope = planChecks([file], { reader: TREE });
    const ran = running(scope);
    for (const id of ["server-tests", "hbots-mobile", "parity"])
      NodeAssert.ok(ran.includes(id), `${file} must run ${id}, ran ${ran.join(",")}`);
  }
  const doc = classifyPath("docs/user/t3-connect-troubleshooting.md");
  NodeAssert.deepEqual(doc.checks, ["server-tests"]);
});

NodeTest.test("vitest setup and config files run the server tests whole", () => {
  for (const file of [
    "apps/server/vite.config.ts",
    "apps/server/tsconfig.json",
    "apps/server/tsconfig.typecheck-tests-core.json",
    "apps/server/src/testUtils/gitConfig.setup.ts",
    "apps/server/src/testUtils/managedServiceEnv.setup.ts",
    "apps/server/src/testUtils/shardWeights.json",
    "packages/shared/src/testing/xdgGlobalSetup.ts",
    "packages/contracts/package.json",
  ]) {
    const plan = planOf(planChecks([file], { reader: TREE }), "server-tests");
    NodeAssert.equal(plan.mode, "whole", file);
    NodeAssert.ok(plan.args.includes("src/personal"), file);
  }
  // an ordinary source file still selects.
  const plan = planOf(
    planChecks(["apps/server/src/personal/push/PersonalPushService.ts"], {
      reader: TREE,
    }),
    "server-tests",
  );
  NodeAssert.equal(plan.mode, "selected");
});

NodeTest.test("a file read by path selects its reader whatever its extension", () => {
  const select = (file) => planOf(planChecks([file], { reader: TREE }), "server-tests").args;
  NodeAssert.ok(
    select("docs/user/t3-connect-troubleshooting.md").includes(
      "src/cloud/ConnectReachability.test.ts",
    ),
  );
  NodeAssert.ok(
    select("apps/server/src/bin.ts").includes("src/provider/CodexManagedRuntime.test.ts"),
  );
  NodeAssert.ok(
    select(
      "apps/server/src/orchestration-v2/testkit/fixtures/delegated_task_status/codex_transcript.ndjson",
    ).includes("src/mcp/OrchestratorMcpToolkit.integration.test.ts"),
  );
  // a module that names the changed file carries it on to the tests that import the module
  const adblock = select("scripts/personal/adblock/build-list.mjs");
  NodeAssert.ok(
    adblock.some((file) => /adblock/i.test(file)),
    adblock.join(","),
  );
});

NodeTest.test("a server-only change runs the resilience journeys too", () => {
  const plan = planOf(
    planChecks(["apps/server/src/persistence/Migrations.ts"], { reader: TREE }),
    "e2e",
  );
  NodeAssert.equal(plan.mode, "selected");
  for (const id of ["offline-queue", "offline-network", "stale-deploy", "bots-list-chat"])
    NodeAssert.ok(plan.args.includes(id), id);
  NodeAssert.equal(plan.args.length, 12);
});

NodeTest.test("a Kotlin module without unit tests is a stated skip, never an empty run", () => {
  const file = "apps/hbots-mobile/modules/hbots-window/android/src/main/java/x/Foo.kt";
  const plan = planOf(planChecks([file], { reader: TREE }), "hbots-mobile-kotlin");
  NodeAssert.equal(plan.mode, "skip");
  NodeAssert.match(plan.reason, /hbots-window has no unit tests/);
  const defs = JSON.parse(NodeFS.readFileSync(GATES_JSON, "utf8"));
  const def = defs.find((entry) => entry.id === "hbots-mobile-kotlin");
  NodeAssert.throws(
    () => commandsFor({ id: "hbots-mobile-kotlin", mode: "selected", args: [] }, def),
    /selected plan with no args/,
  );
  const updater = planOf(
    planChecks(["apps/hbots-mobile/modules/hbots-updater/android/build.gradle"], {
      reader: TREE,
    }),
    "hbots-mobile-kotlin",
  );
  NodeAssert.equal(updater.mode, "selected");
});

NodeTest.test(
  "a new scripts folder or an unknown root file stops the plan; root config runs everything",
  () => {
    for (const file of [
      "scripts/personal/newtool/run.mjs",
      "scripts/brandnew/x.ts",
      "scripts/deep/er/x.ts",
      "random-root-file.txt",
      "notes.json",
    ])
      NodeAssert.equal(classifyPath(file).kind, "unmapped", file);
    for (const file of [
      ".npmrc",
      "vitest.config.ts",
      "tsconfig.json",
      ".oxlintrc.json",
      ".env.test",
    ])
      NodeAssert.equal(classifyPath(file).kind, "toolchain", file);
    for (const file of [
      "scripts/test-cached.ts",
      "scripts/scenarios/t3.ts",
      "scripts/mobile-e2e/x.ts",
      "scripts/licenses/x.mjs",
      ".gitignore",
      "README.md",
      "LICENSE",
      "t3.json",
    ])
      NodeAssert.equal(classifyPath(file).kind, "none", file);
  },
);

NodeTest.test("files the root vite config imports or loads are toolchain", () => {
  for (const file of ["infra/task-cache/src/remoteCache.ts", "oxlint-plugin-t3code/index.ts"])
    NodeAssert.equal(classifyPath(file).kind, "toolchain", file);
  NodeAssert.equal(classifyPath("infra/relay/package.json").kind, "none");
});

NodeTest.test("the fs reader and the git reader select the same tests", () => {
  const head = git(REPO, "rev-parse", "HEAD");
  // A fresh fs reader builds its own graph each time; the one git reader reuses
  // its graph, so the comparison also covers that reuse.
  const committed = gitReader(REPO, head);
  for (const file of [
    "apps/hbots-mobile/src/dpop.ts",
    "apps/hbots-mobile/src/pairing.ts",
    "apps/server/src/bin.ts",
    "packages/shared/src/dpop.ts",
    "apps/server/src/personal/push/PersonalPushService.ts",
  ]) {
    const fromFs = planOf(planChecks([file], { reader: fsReader(REPO) }), "server-tests").args;
    const fromGit = planOf(planChecks([file], { reader: committed }), "server-tests").args;
    NodeAssert.deepEqual(fromFs, fromGit, file);
  }
  // dpop.ts is reached through vi.mock in a server test, so both readers select it
  const dpop = planOf(
    planChecks(["apps/hbots-mobile/src/dpop.ts"], { reader: TREE }),
    "server-tests",
  ).args;
  NodeAssert.ok(
    dpop.includes("src/personal/auth/orchestrationProtocolUpgrade.integration.test.ts"),
  );
});

NodeTest.test("a changed or added server test runs itself, a deleted one is never named", () => {
  withFixture((f) => {
    const dir = "apps/server/src/personal/push";
    // an existing test changes, and a new test is added, with no source change
    NodeFS.appendFileSync(NodePath.join(f.repo, dir, "PersonalPushService.test.ts"), "// edit\n");
    NodeFS.writeFileSync(
      NodePath.join(f.repo, dir, "Fresh.test.ts"),
      'import * as Push from "./PersonalPushService.ts";\nPush.push;\n',
    );
    NodeFS.writeFileSync(NodePath.join(f.repo, dir, "Gone.test.ts"), "export {};\n");
    const before = commit(f.repo, "tests only");
    NodeFS.rmSync(NodePath.join(f.repo, dir, "Gone.test.ts"));
    const head = commit(f.repo, "delete a test");
    const select = (sha, paths) =>
      planOf(planChecks(paths, { reader: gitReader(f.repo, sha) }), "server-tests");
    const changed = select(before, [`${dir}/PersonalPushService.test.ts`, `${dir}/Fresh.test.ts`]);
    NodeAssert.equal(changed.mode, "selected");
    NodeAssert.deepEqual(changed.args, [
      "src/personal/push/Fresh.test.ts",
      "src/personal/push/PersonalPushService.test.ts",
    ]);
    // a lone changed test used to select nothing, so only the always-run tests ran
    const lone = select(before, [`${dir}/Fresh.test.ts`]);
    NodeAssert.deepEqual(lone.args, ["src/personal/push/Fresh.test.ts"]);
    // a deleted test is not at the head, so no arg names a file that matches nothing
    const gone = select(head, [`${dir}/Gone.test.ts`]);
    NodeAssert.ok(!gone.args.some((arg) => arg.includes("Gone")), gone.args.join(","));
    NodeAssert.ok(gone.args.length > 0);
  });
});

NodeTest.test("a changed test of the real tree selects itself", () => {
  const select = (file) => planOf(planChecks([file], { reader: TREE }), "server-tests").args;
  for (const file of [
    "apps/server/src/personal/projects/projectText.test.ts",
    "apps/server/src/mcp/toolkits/bots/projectHandlers.test.ts",
    "apps/server/src/personal/tasks/PersonalTaskService.test.ts",
  ])
    NodeAssert.ok(select(file).includes(file.slice("apps/server/".length)), file);
});

NodeTest.test("a changed test or journey file of any selecting check selects itself", () => {
  const read = (file) => planOf(planChecks([file], { reader: TREE }), "hbots-mobile-kotlin");
  const kotlin = read(
    "apps/hbots-mobile/modules/hbots-camera/android/src/test/java/expo/modules/hbotscamera/CameraTest.kt",
  );
  NodeAssert.equal(kotlin.mode, "selected");
  NodeAssert.ok(kotlin.args.includes(":hbots-camera:testDebugUnitTest"));
  // an e2e journey file runs every journey, and so does the runner that loads them
  for (const file of [
    "scripts/personal/e2e/offlineQueue.mjs",
    "scripts/personal/node/e2e-smoke.mjs",
    "scripts/personal/testing/seed.mjs",
  ]) {
    const e2e = planOf(planChecks([file], { reader: TREE }), "e2e");
    NodeAssert.equal(e2e.mode, "selected", file);
    NodeAssert.equal(e2e.args.length, 12, file);
  }
  const tools = planOf(
    planChecks(["scripts/personal/linux/hbots-release/tests/idle.test.mjs"], {
      reader: TREE,
    }),
    "release-tools",
  );
  NodeAssert.ok(tools.args.includes("scripts/personal/linux/hbots-release/tests/idle.test.mjs"));
});

NodeTest.test(
  "a changed server file read as text or behind a spawned entry selects the reader",
  () => {
    const select = (file) => planOf(planChecks([file], { reader: TREE }), "server-tests").args;
    // bin.ts imports binMain.ts, and CodexManagedRuntime.test.ts spawns bin.ts
    NodeAssert.ok(
      select("apps/server/src/binMain.ts").includes("src/provider/CodexManagedRuntime.test.ts"),
    );
    // machineImportProvisioning.test.ts reads PersonalBotService.ts as text
    NodeAssert.ok(
      select("apps/server/src/personal/PersonalBotService.ts").includes(
        "src/personal/connections/machineImportProvisioning.test.ts",
      ),
    );
  },
);

NodeTest.test("a spawned entry and a text read carry through a small fixture tree", () => {
  withFixture((f) => {
    const src = NodePath.join(f.repo, "apps/server/src/personal");
    NodeFS.writeFileSync(NodePath.join(src, "entry.ts"), 'import "./inner.ts";\n');
    NodeFS.writeFileSync(NodePath.join(src, "inner.ts"), "export const inner = 1;\n");
    NodeFS.writeFileSync(NodePath.join(src, "deep.ts"), "export const deep = 1;\n");
    NodeFS.writeFileSync(
      NodePath.join(src, "spawn.test.ts"),
      'import * as Path from "node:path";\nPath.join(__dirname, "entry.ts");\n',
    );
    NodeFS.writeFileSync(
      NodePath.join(src, "reader.test.ts"),
      'import { push } from "./push/PersonalPushService.ts";\nnew URL("./deep.ts", import.meta.url);\npush;\n',
    );
    const head = commit(f.repo, "entry and text reader");
    const select = (file) =>
      planOf(
        planChecks([`apps/server/src/personal/${file}`], { reader: gitReader(f.repo, head) }),
        "server-tests",
      ).args;
    NodeAssert.ok(select("inner.ts").includes("src/personal/spawn.test.ts"));
    NodeAssert.ok(select("entry.ts").includes("src/personal/spawn.test.ts"));
    NodeAssert.ok(select("deep.ts").includes("src/personal/reader.test.ts"));
  });
});

NodeTest.test("the Kotlin dependency regex reads every project() form", () => {
  const forms = [
    "implementation project(':util')",
    'implementation project(":util")',
    "api project(':util')",
    "testImplementation project(':util')",
    "implementation(project(':util'))",
    'implementation(project(":util"))',
    'api( project( ":util" ) )',
    "debugImplementation project(path: ':util')",
  ];
  for (const form of forms)
    withFixture((f) => {
      const mod = (name, files) => {
        for (const [rel, text] of Object.entries(files)) {
          NodeFS.mkdirSync(NodePath.dirname(NodePath.join(f.repo, rel)), { recursive: true });
          NodeFS.writeFileSync(NodePath.join(f.repo, rel), text);
        }
      };
      const base = "apps/hbots-mobile/modules";
      mod("util", { [`${base}/util/android/src/main/Util.kt`]: "class Util\n" });
      mod("app", {
        [`${base}/app/android/build.gradle`]: `dependencies {\n  ${form}\n}\n`,
        [`${base}/app/android/src/test/AppTest.kt`]: "class AppTest\n",
      });
      const head = commit(f.repo, "kotlin fake");
      const plan = planOf(
        planChecks([`${base}/util/android/src/main/Util.kt`], { reader: gitReader(f.repo, head) }),
        "hbots-mobile-kotlin",
      );
      NodeAssert.equal(plan.mode, "selected", form);
      NodeAssert.deepEqual(plan.args, [":app:testDebugUnitTest"], form);
    });
});

NodeTest.test(
  "N6: Gradle comments are not dependencies, build.gradle.kts and path = are read",
  () => {
    const cases = [
      {
        file: "build.gradle",
        text: "dependencies {\n  // implementation project(':util')\n}\n",
        dependent: false,
      },
      {
        file: "build.gradle",
        text: "dependencies {\n  /* implementation project(':util') */\n}\n",
        dependent: false,
      },
      {
        file: "build.gradle",
        text: "dependencies {\n  /*\n   implementation project(':util')\n  */\n}\n",
        dependent: false,
      },
      {
        file: "build.gradle",
        text: "dependencies {\n  implementation project(':util') // real\n}\n",
        dependent: true,
      },
      {
        file: "build.gradle.kts",
        text: 'dependencies {\n  implementation(project(":util"))\n}\n',
        dependent: true,
      },
      {
        file: "build.gradle.kts",
        text: 'dependencies {\n  implementation(project(path = ":util"))\n}\n',
        dependent: true,
      },
      {
        file: "build.gradle.kts",
        text: 'dependencies {\n  // api(project(":util"))\n}\n',
        dependent: false,
      },
      {
        file: "build.gradle",
        text: "dependencies {\n  implementation project(path = ':util')\n}\n",
        dependent: true,
      },
      // N9: a "/*" inside a string (a glob) is not a block comment.
      {
        file: "build.gradle",
        text: "dependencies {\n  implementation fileTree(dir: 'libs', include: ['**/*.jar'])\n  implementation project(':util')\n}\n/** doc */\n",
        dependent: true,
      },
      {
        file: "build.gradle.kts",
        text: 'dependencies {\n  implementation(fileTree("libs") { include("**/*.jar") })\n  implementation(project(":util"))\n}\n/* end */\n',
        dependent: true,
      },
      // A "//" inside a string (a URL) does not hide what follows on the line.
      {
        file: "build.gradle",
        text: "dependencies {\n  def u = 'https://x.test/a'; implementation project(':util')\n}\n",
        dependent: true,
      },
      // A project() named only inside a comment that follows a string stays out.
      {
        file: "build.gradle",
        text: "dependencies {\n  implementation 'a:b:1' /* implementation project(':util') */\n}\n",
        dependent: false,
      },
    ];
    for (const { file, text, dependent } of cases)
      withFixture((f) => {
        const base = "apps/hbots-mobile/modules";
        const put = (rel, body) => {
          NodeFS.mkdirSync(NodePath.dirname(NodePath.join(f.repo, rel)), { recursive: true });
          NodeFS.writeFileSync(NodePath.join(f.repo, rel), body);
        };
        put(`${base}/util/android/src/main/Util.kt`, "class Util\n");
        put(`${base}/util/android/src/test/UtilTest.kt`, "class UtilTest\n");
        put(`${base}/app/android/${file}`, text);
        put(`${base}/app/android/src/test/AppTest.kt`, "class AppTest\n");
        const head = commit(f.repo, "kotlin fake");
        const plan = planOf(
          planChecks([`${base}/util/android/src/main/Util.kt`], {
            reader: gitReader(f.repo, head),
          }),
          "hbots-mobile-kotlin",
        );
        NodeAssert.deepEqual(
          plan.args,
          dependent
            ? [":app:testDebugUnitTest", ":util:testDebugUnitTest"]
            : [":util:testDebugUnitTest"],
          `${file}: ${text}`,
        );
      });
  },
);

NodeTest.test("a shared file moved away selects the tests whose modules still name it", () => {
  withFixture((f) => {
    const pkg = NodePath.join(f.repo, "packages/shared");
    NodeFS.mkdirSync(NodePath.join(pkg, "src"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(pkg, "package.json"),
      JSON.stringify({ name: "@x/shared", exports: { "./Array": "./src/Array.ts" } }),
    );
    NodeFS.writeFileSync(NodePath.join(pkg, "src/Array.ts"), "export const arr = 1;\n");
    const dir = NodePath.join(f.repo, "apps/server/src/personal/push");
    NodeFS.writeFileSync(
      NodePath.join(dir, "UsesArray.ts"),
      'import { arr } from "@x/shared/Array";\nexport const use = arr;\n',
    );
    NodeFS.writeFileSync(
      NodePath.join(dir, "UsesArray.test.ts"),
      'import { use } from "./UsesArray.ts";\nuse;\n',
    );
    commit(f.repo, "shared array");
    // the file moves to another package and its importer is not updated
    NodeFS.mkdirSync(NodePath.join(f.repo, "packages/contracts/src"), { recursive: true });
    NodeFS.renameSync(
      NodePath.join(pkg, "src/Array.ts"),
      NodePath.join(f.repo, "packages/contracts/src/Array.ts"),
    );
    const head = commit(f.repo, "move Array");
    const plan = planOf(
      planChecks(["packages/shared/src/Array.ts", "packages/contracts/src/Array.ts"], {
        reader: gitReader(f.repo, head),
      }),
      "server-tests",
    );
    NodeAssert.ok(plan.args.includes("src/personal/push/UsesArray.test.ts"), plan.args.join(","));
  });
});

NodeTest.test(
  "N5: a changed spawned entry selects the importers of the module that names it",
  () => {
    withFixture((f) => {
      const src = NodePath.join(f.repo, "apps/server/src/personal");
      NodeFS.writeFileSync(NodePath.join(src, "entry.ts"), "export const entry = 1;\n");
      // a test spawns the entry by name, so the entry is in the import graph
      NodeFS.writeFileSync(
        NodePath.join(src, "spawn.test.ts"),
        'import * as Path from "node:path";\nPath.join(__dirname, "entry.ts");\n',
      );
      // a non-test module names the entry too, and another test imports that module
      NodeFS.writeFileSync(
        NodePath.join(src, "Worker.ts"),
        'export const worker = new URL("./entry.ts", import.meta.url);\n',
      );
      NodeFS.writeFileSync(
        NodePath.join(src, "worker.test.ts"),
        'import { worker } from "./Worker.ts";\nworker;\n',
      );
      const head = commit(f.repo, "entry named by a module");
      const args = planOf(
        planChecks(["apps/server/src/personal/entry.ts"], { reader: gitReader(f.repo, head) }),
        "server-tests",
      ).args;
      NodeAssert.ok(args.includes("src/personal/spawn.test.ts"), args.join(","));
      NodeAssert.ok(args.includes("src/personal/worker.test.ts"), args.join(","));
    });
  },
);

// 336 before the 1.68.0 upstream merge, 250 after: upstream's server.ts no longer imports
// DocumentText.ts, which names bin.ts as its worker entry, so fewer tests reach it.
NodeTest.test("N5: a change to bin.ts of the real tree selects 240 or more tests", () => {
  const args = planOf(
    planChecks(["apps/server/src/bin.ts"], { reader: TREE }),
    "server-tests",
  ).args;
  NodeAssert.ok(args.length >= 240, `bin.ts selected ${args.length}`);
  NodeAssert.ok(args.includes("src/provider/CodexManagedRuntime.test.ts"));
});

NodeTest.test("N8: a 60,000 character run in a test plans in under one second", () => {
  withFixture((f) => {
    const src = NodePath.join(f.repo, "apps/server/src/personal/push");
    NodeFS.writeFileSync(
      NodePath.join(src, "blob.test.ts"),
      `import { push } from "./PersonalPushService.ts";\nconst blob = "${"a".repeat(60_000)}";\npush;\nblob;\n`,
    );
    const head = commit(f.repo, "a long run");
    const reader = gitReader(f.repo, head);
    const started = Date.now();
    const plan = planOf(
      planChecks(["apps/server/src/personal/push/PersonalPushService.ts"], { reader }),
      "server-tests",
    );
    const took = Date.now() - started;
    NodeAssert.ok(plan.args.includes("src/personal/push/blob.test.ts"));
    NodeAssert.ok(took < 1000, `planning took ${took} ms`);
  });
});

NodeTest.test("N7: vi.doMock, vi.importActual and vi.importMock name a dependency", () => {
  const forms = [
    'vi.doMock("./lonely", () => ({}));',
    'await vi.importActual("./lonely");',
    'await vi.importActual<typeof import("./lonely")>("./lonely");',
    'await vi.importMock("./lonely");',
  ];
  for (const form of forms)
    withFixture((f) => {
      const src = NodePath.join(f.repo, "apps/server/src/personal");
      NodeFS.writeFileSync(NodePath.join(src, "lonely.ts"), "export const lonely = 1;\n");
      NodeFS.writeFileSync(NodePath.join(src, "mocker.test.ts"), `${form}\n`);
      const head = commit(f.repo, "a mocked file");
      const args = planOf(
        planChecks(["apps/server/src/personal/lonely.ts"], { reader: gitReader(f.repo, head) }),
        "server-tests",
      ).args;
      NodeAssert.ok(args.includes("src/personal/mocker.test.ts"), `${form}: ${args.join(",")}`);
    });
});

NodeTest.test("B1: a changed test that no gate runs is listed as not run", () => {
  const scope = planChecks(
    [
      "packages/ssh/src/tunnel.test.ts",
      "apps/server/src/auth/EnvironmentAuth.test.ts",
      "apps/web/src/browserHistoryStore.browser.test.ts",
      "scripts/personal/e2e/page-errors.test.mjs",
      // these seven are run by a gate
      "apps/server/src/personal/projects/projectText.test.ts",
      "apps/web/src/authBootstrap.test.ts",
      "packages/personal-client/src/bots/index.test.ts",
      "packages/shared/src/AgentScope.test.ts",
      "packages/contracts/src/server.test.ts",
      "apps/server/src/testUtils/migrationTemplate.test.ts",
      "scripts/personal/linux/hbots-release/tests/idle.test.mjs",
      // a source file is not a test
      "packages/shared/src/AgentScope.ts",
    ],
    { reader: TREE },
  );
  NodeAssert.deepEqual(scope.notRun, [
    "packages/ssh/src/tunnel.test.ts",
    "apps/server/src/auth/EnvironmentAuth.test.ts",
    "apps/web/src/browserHistoryStore.browser.test.ts",
    "scripts/personal/e2e/page-errors.test.mjs",
  ]);
  // a toolchain change runs every check whole and still names the unrun test
  const toolchain = planChecks(["package.json", "packages/ssh/src/tunnel.test.ts"], {
    reader: TREE,
  });
  NodeAssert.deepEqual(toolchain.notRun, ["packages/ssh/src/tunnel.test.ts"]);
});

NodeTest.test(
  "B1: a deleted test is not listed, the builder command and evidence name the rest",
  () => {
    withFixture((f) => {
      const dir = "apps/server/src/auth";
      NodeFS.mkdirSync(NodePath.join(f.repo, dir), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(f.repo, dir, "Gone.test.ts"), "export {};\n");
      const before = commit(f.repo, "add auth tests");
      NodeFS.writeFileSync(NodePath.join(f.repo, dir, "Fresh.test.ts"), "export {};\n");
      NodeFS.rmSync(NodePath.join(f.repo, dir, "Gone.test.ts"));
      const head = commit(f.repo, "a test added and one deleted");
      const scope = planChecks([`${dir}/Fresh.test.ts`, `${dir}/Gone.test.ts`], {
        reader: gitReader(f.repo, head),
      });
      NodeAssert.deepEqual(scope.notRun, [`${dir}/Fresh.test.ts`]);
      const out = cli(f.repo, "--base", before, "--head", head, "--commands");
      NodeAssert.equal(out.status, 0, out.stderr);
      NodeAssert.match(out.stderr, new RegExp(`not run by any gate: ${dir}/Fresh\\.test\\.ts`));
      NodeAssert.doesNotMatch(out.stderr + out.stdout, /not run by any gate: .*Gone/);
      // stdout carries commands only, so a shell can run it
      NodeAssert.doesNotMatch(out.stdout, /not run by any gate/);
      const printed = cli(f.repo, "--base", before, "--head", head);
      NodeAssert.match(
        printed.stdout,
        /not run by any gate: apps\/server\/src\/auth\/Fresh\.test\.ts/,
      );
      const json = JSON.parse(cli(f.repo, "--base", before, "--head", head, "--json").stdout);
      NodeAssert.deepEqual(json.notRun, [`${dir}/Fresh.test.ts`]);
    });
  },
);

NodeTest.test(
  "a server change runs the planner's own tests, and never every release tool test",
  () => {
    const planner = ["gate-scope", "golden-selection", "planner-replay"].map(
      (name) => `scripts/personal/linux/hbots-release/tests/${name}.test.mjs`,
    );
    for (const file of [
      "apps/server/src/personal/PersonalBotService.ts",
      "apps/server/src/personal/Brand-new.test.ts",
      "apps/server/package.json",
      "apps/server/vite.config.ts",
    ]) {
      const plan = planOf(planChecks([file], { reader: TREE }), "release-tools");
      NodeAssert.equal(plan.mode, "selected", file);
      for (const test of planner) NodeAssert.ok(plan.args.includes(test), `${file}: ${test}`);
      NodeAssert.ok(plan.args.length < 12, `${file} selects ${plan.args.length} files`);
    }
  },
);
