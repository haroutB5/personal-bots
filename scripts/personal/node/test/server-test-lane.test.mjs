import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeURL from "node:url";
import { WeightedShardSequencer } from "../../../../apps/server/src/testUtils/weightedShardSequencer.ts";
import { fsReader, SERVER_GATE_DIRS } from "../../linux/hbots-release/lib/serverTestSelect.mjs";
import { parseList, planLane } from "../server-test-lane.mjs";

const iso = ["src/a/One.test.ts", "src/b/Two.test.ts"];

NodeTest.test("list keeps paths and drops comments and blanks", () => {
  NodeAssert.deepEqual(parseList("# why\nsrc/a/One.test.ts # leak\n\n  src/b/Two.test.ts\n"), iso);
});

NodeTest.test(
  "all: reuse run excludes the isolated files, then the isolated lane runs them",
  () => {
    const runs = planLane("all", ["--shard=1/2", "src/a", "src/c"], iso);
    NodeAssert.deepEqual(runs[0], [
      "test",
      "run",
      "--no-isolate",
      "--exclude",
      "src/a/One.test.ts",
      "--exclude",
      "src/b/Two.test.ts",
      "--shard=1/2",
      "src/a",
      "src/c",
    ]);
    NodeAssert.deepEqual(runs[1], ["test", "run", "--shard=1/2", "src/a/One.test.ts"]);
    NodeAssert.equal(runs.length, 2);
  },
);

NodeTest.test("a gate with no filter runs every isolated file", () => {
  const runs = planLane("all", ["--shard=2/2"], iso);
  NodeAssert.deepEqual(runs[1], ["test", "run", "--shard=2/2", ...iso]);
});

NodeTest.test("selected files outside the list start no isolated lane", () => {
  const runs = planLane("all", ["src/c/Three.test.ts"], iso);
  NodeAssert.equal(runs.length, 1);
});

NodeTest.test("a selected isolated file runs only in the isolated lane", () => {
  const runs = planLane("all", ["src/b/Two.test.ts", "src/c/Three.test.ts"], iso);
  NodeAssert.ok(runs[0].includes("--exclude"));
  NodeAssert.deepEqual(runs[1], ["test", "run", "src/b/Two.test.ts"]);
});

NodeTest.test("reuse off is one plain isolated run", () => {
  NodeAssert.deepEqual(planLane("all", ["--shard=1/2", "src"], iso, { reuse: false }), [
    ["test", "run", "--shard=1/2", "src"],
  ]);
});

NodeTest.test("an empty list still reuses", () => {
  NodeAssert.deepEqual(planLane("all", ["src"], []), [["test", "run", "--no-isolate", "src"]]);
});

NodeTest.test("a shard that names paths gets the always-run files, any other run does not", () => {
  const plan = (...args) => planLane("reuse", args, [], { always: ["src/z.test.ts"] })[0].slice(3);
  NodeAssert.deepEqual(plan("--shard=1/2", "src/a"), plan("--shard=1/2", "src/a", "src/z.test.ts"));
  NodeAssert.deepEqual(plan("--shard=1/2"), ["--shard=1/2"]);
  NodeAssert.deepEqual(plan("src/a"), ["src/a"]);
  // The path after --exclude is no filter, and every lane keeps it.
  const skip = ["--shard=1/2", "--exclude", "src/b/Two.test.ts"];
  NodeAssert.deepEqual(plan(...skip), skip);
  NodeAssert.deepEqual(
    planLane("isolated", [...skip, "src/a"], iso, { always: ["src/z.test.ts"] }),
    [["test", "run", ...skip, "src/a/One.test.ts"]],
  );
});

NodeTest.test("unknown lane is refused", () => {
  NodeAssert.throws(() => planLane("both", [], iso), /unknown lane/);
});

const TREE = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "../../../..",
);
const SERVER = NodePath.join(TREE, "apps/server");
const GATE = JSON.parse(
  NodeFS.readFileSync(NodePath.join(TREE, "scripts/personal/node/gates-linux.scoped.json"), "utf8"),
).find((gate) => gate.id === "server-tests");
const SERVER_TESTS = fsReader(TREE)
  .listFiles("apps/server/src")
  .filter((file) => file.endsWith(".test.ts"))
  .map((file) => file.slice("apps/server/".length));

/** The `vp` calls a gate command makes, from the real lane script with a `vp` that only writes them down. */
function vpCalls(command) {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hbots-lane-"));
  try {
    const calls = NodePath.join(dir, "calls");
    const vp = `#!/usr/bin/env node
require("node:fs").appendFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(2)) + "\\n");
`;
    NodeFS.writeFileSync(NodePath.join(dir, "vp"), vp, { mode: 0o755 });
    const env = { ...process.env, PATH: `${dir}:${process.env.PATH}` };
    delete env.SERVER_TEST_REUSE;
    const done = NodeChildProcess.spawnSync("bash", ["-c", command], { cwd: SERVER, env });
    NodeAssert.equal(done.status, 0, String(done.stderr));
    return NodeFS.readFileSync(calls, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
}

/** The files one `vp test run` starts: its filters and excludes, then the server's own sequencer. */
async function filesOf(call) {
  const [filters, excluded] = [[], []];
  let shard;
  for (let at = 2; at < call.length; at++) {
    if (call[at] === "--exclude") excluded.push(call[++at]);
    else if (call[at].startsWith("--shard=")) {
      const [index, count] = call[at].slice(8).split("/").map(Number);
      shard = { index, count };
    } else if (!call[at].startsWith("-")) filters.push(call[at]);
  }
  const files = SERVER_TESTS.filter(
    (file) => !excluded.includes(file) && filters.some((filter) => file.includes(filter)),
  );
  if (!shard) return files;
  const sequencer = new WeightedShardSequencer({ config: { root: SERVER, shard } });
  const specs = files.map((file) => ({ moduleId: NodePath.join(SERVER, file), file }));
  return (await sequencer.shard(specs)).map((spec) => spec.file);
}

// The commands of the 1.68.20 gates file: the gates of the next release still run these.
const GUARDS = GATE.concurrent[0][0].split(" ").filter((word) => word.endsWith(".test.ts"));
const UNEQUAL = [1, 2].map((shard) =>
  [
    `NODE_ENV=test node ../../scripts/personal/node/server-test-lane.mjs all --shard=${shard}/2 {args}`,
    ...(shard === 1 ? GUARDS : []),
  ].join(" "),
);

for (const [name, commands] of [
  ["the gates file", GATE.concurrent.map((lane) => lane[0])],
  ["the 1.68.20 commands, with the always-run files on shard 1 only", UNEQUAL],
])
  NodeTest.test(`two shards run every server test file exactly once: ${name}`, async () => {
    NodeAssert.equal(commands.length, 2);
    const runs = commands
      .flatMap((command) => vpCalls(command.replace("{args}", SERVER_GATE_DIRS.join(" "))))
      .map(filesOf);
    const ran = (await Promise.all(runs)).flat();
    const planned = SERVER_TESTS.filter((file) =>
      [...SERVER_GATE_DIRS, ...GUARDS].some((filter) => file.includes(filter)),
    );
    NodeAssert.ok(
      planned.length > 700 && planned.includes("src/testUtils/migrationTemplate.test.ts"),
    );
    NodeAssert.deepEqual(
      planned.filter((file) => !ran.includes(file)),
      [],
      "never run",
    );
    NodeAssert.deepEqual(
      ran.filter((file, at) => ran.indexOf(file) !== at),
      [],
      "run twice",
    );
    NodeAssert.equal(ran.length, planned.length);
  });
