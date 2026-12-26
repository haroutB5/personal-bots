#!/usr/bin/env node
// Read-only: lists every difference between the repo's release tools and the installed
// copies (runner, dev-team tools, PINS.json). Exit 0 = one source of truth, 1 = drift.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const here = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const runnerSrc = NodePath.join(here, "hbots-release");
const toolsSrc = NodePath.join(here, "dev-team-tools");
const runner = process.argv[2] ?? `${NodeOS.homedir()}/.personal-bots/run/hbots-release-linux`;
const tools = process.argv[3] ?? "/home/harout/Claude/AI/dev-team/tools";

const read = (file) => (NodeFS.existsSync(file) ? NodeFS.readFileSync(file) : null);
const sha = (buffer) => NodeCrypto.createHash("sha256").update(buffer).digest("hex");
const mjs = (dir) =>
  NodeFS.readdirSync(dir)
    .filter((name) => name.endsWith(".mjs"))
    .sort();

// Which side moved: does the installed content match an older committed version?
function origin(source, installed) {
  const git = (...args) =>
    NodeChildProcess.execFileSync("git", ["-C", here, ...args], { maxBuffer: 64 * 1024 * 1024 });
  const path = NodePath.relative(git("rev-parse", "--show-toplevel").toString().trim(), source);
  for (const commit of git("log", "--format=%h", "--", `:/${path}`).toString().split("\n")) {
    if (!commit) continue;
    try {
      if (sha(git("show", `${commit}:${path}`)) === sha(installed))
        return `installed is OLD: it matches ${commit}`;
    } catch {}
  }
  return "installed holds changes no commit has";
}

const pairs = [
  ...mjs(runnerSrc).map((n) => [NodePath.join(runnerSrc, n), NodePath.join(runner, n)]),
  ...mjs(NodePath.join(runnerSrc, "lib")).map((n) => [
    NodePath.join(runnerSrc, "lib", n),
    NodePath.join(runner, "lib", n),
  ]),
  // Every dev-team tool that exists in both places, not only the ones install.sh copies.
  ...NodeFS.readdirSync(toolsSrc)
    .filter((n) => NodeFS.statSync(NodePath.join(toolsSrc, n)).isFile())
    .filter((n) => NodeFS.existsSync(NodePath.join(tools, n)))
    .sort()
    .map((n) => [NodePath.join(toolsSrc, n), NodePath.join(tools, n)]),
];

const findings = [];
for (const [source, installed] of pairs) {
  const a = read(source);
  const b = read(installed);
  if (b === null) findings.push(`MISSING  ${installed}`);
  else if (sha(a) !== sha(b)) {
    findings.push(`DIFFERS  ${NodePath.relative(here, source)} != ${installed} (${origin(source, b)})`);
  }
}

for (const [label, pinsDir, toolsDir] of [
  ["repo PINS.json", runnerSrc, toolsSrc],
  ["installed PINS.json", runner, tools],
]) {
  const raw = read(NodePath.join(pinsDir, "PINS.json"));
  if (raw === null) {
    findings.push(`MISSING  ${label}`);
    continue;
  }
  for (const [name, want] of Object.entries(JSON.parse(raw).files)) {
    const file = name.startsWith("tools/")
      ? NodePath.join(toolsDir, name.slice(6))
      : NodePath.join(pinsDir, name);
    const content = read(file);
    if (content === null || sha(content) !== want) findings.push(`STALE    ${label}: ${name}`);
  }
}

for (const line of findings) console.log(line);
console.log(`${findings.length} difference(s) across ${pairs.length} file pairs`);
process.exit(findings.length ? 1 : 0);
