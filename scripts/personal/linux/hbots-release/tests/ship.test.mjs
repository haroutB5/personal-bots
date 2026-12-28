// hbots ship from a branch to the live record, in a throwaway world (shipFixture.mjs).
// Run: node --test scripts/personal/linux/hbots-release/tests/ship.test.mjs
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import { liveRecord } from "../../hbots-ship/lib/arm.mjs";
import { packageDamage } from "../../hbots-ship/lib/checks.mjs";
import { finisherArgs, newerThan, withoutEvidence } from "../../hbots-ship/lib/release.mjs";
import { APP_BUILD_AFTER } from "../../hbots-upstream-sync/lib/appBuild.mjs";
import { makeShip } from "./shipFixture.mjs";

const NOTES = ["--notes", "A note about notes."];

// Side by side: each has its own server, repo and folders, and mostly waits.
NodeTest.describe("hbots ship", { concurrency: true }, () => {
  NodeTest.it("branch to live record: one command, one recorded OK", async (t) => {
    const s = await makeShip(t);
    const first = await s.ship(...NOTES);
    NodeAssert.equal(first.status, 0, first.text);
    NodeAssert.match(first.text, /READY: hbots 9\.9\.1, nothing is armed/);
    NodeAssert.match(first.text, new RegExp(`rollback +9\\.9\\.0 \\(${s.env.rollback}\\)`));
    const mainSha = s.git(s.worktree, "rev-parse", "HEAD");
    NodeAssert.equal(s.git(s.worktree, "rev-parse", "HEAD^"), s.env.mainSha);

    // Run again: what passed is kept, and the notes commit is not made twice.
    const again = await s.ship();
    NodeAssert.equal(again.status, 0, again.text);
    NodeAssert.deepEqual(s.calls().sort(), ["gates", "packages", "packages", "rehearse", "stage"]);
    NodeAssert.equal(s.git(s.worktree, "rev-parse", "HEAD"), mainSha);

    // No OK, no arming.
    const { release } = s.env;
    const refused = {
      "no recorded OK": await s.ship("go"),
      "Only Harout can give the OK": await s.ship("ok", "--by", "Opusito", "--release", release),
      "--words": await s.ship("ok", "--by", "Harout", "--release", release),
      "must name the release that is ready": await s.ok("--release", s.env.rollback),
    };
    for (const [why, result] of Object.entries(refused)) {
      NodeAssert.equal(result.status, 1, result.text);
      NodeAssert.ok(result.text.includes(why), result.text);
    }
    NodeAssert.equal(s.armed(), false);
    NodeAssert.equal(s.current(), s.env.rollback);

    const live = await s.ok("--release", release, "--follow");
    NodeAssert.equal(live.status, 0, live.text);
    NodeAssert.match(live.text, /^ARMED .*[^]*9\.9\.1 is live and recorded/m);
    NodeAssert.equal(s.current(), release);
    NodeAssert.equal(s.originTrunk(), mainSha);
    NodeAssert.equal(NodeFS.existsSync(s.worktree), false, "the finisher removes the worktree");
    const record = NodeFS.readFileSync(NodePath.join(s.dir, "LIVE-RECORD.md"), "utf8");
    NodeAssert.match(record, /live_verified/);
    const status = await s.ship("status", "--version", "9.9.1");
    NodeAssert.match(status.text, /OK +by Harout at .*"ship it" \(chat\)/);
    NodeAssert.match(status.text, /is live and recorded/);
  });

  NodeTest.it("a release that fails goes back, and its OK is used up", async (t) => {
    const s = await makeShip(t);
    NodeAssert.equal((await s.ship(...NOTES)).status, 0);
    s.env.flag(`fail-smoke-${s.env.release}`);
    const trunk = s.originTrunk();
    const result = await s.ok("--release", s.env.release, "--follow");
    NodeAssert.equal(result.status, 1, result.text);
    NodeAssert.ok(result.text.includes(`rolled back to 9.9.0 (${s.env.rollback})`), result.text);
    NodeAssert.equal(s.current(), s.env.rollback);
    NodeAssert.equal(s.originTrunk(), trunk);
    const retry = await s.ship("go");
    NodeAssert.equal(retry.status, 1);
    NodeAssert.match(retry.text, /ended as rolled_back.*needs a new OK/);
  });

  NodeTest.it("refuses what must not ship, and an OK for something else", async (t) => {
    const s = await makeShip(t);
    const refusedShip = async (why, ...args) => {
      const result = await s.ship(...NOTES, ...args);
      NodeAssert.equal(result.status, 1, result.text);
      NodeAssert.match(result.text, why);
    };

    const stray = NodePath.join(s.worktree, "stray.ts");
    NodeFS.writeFileSync(stray, "");
    await refusedShip(/uncommitted changes: \?\? stray\.ts/);
    NodeFS.rmSync(stray);

    const tool = NodePath.join(s.places.tools, "gate-evidence.mjs");
    const before = NodeFS.readFileSync(tool);
    NodeFS.appendFileSync(tool, "// by hand\n");
    await refusedShip(/differ from trunk[^]*gate-evidence\.mjs \(holds changes git never had\)/);
    NodeFS.writeFileSync(tool, before);

    const damage = "warning: glibc: /usr/lib/libc.so.6 (SHA256 checksum mismatch)";
    NodeFS.writeFileSync(s.at("damage"), `${damage}\n`);
    await refusedShip(/Damaged system packages:\n +warning: glibc/);
    NodeFS.rmSync(s.at("damage"));

    NodeFS.writeFileSync(s.at("gates-red"), "");
    await refusedShip(/The gates failed/);
    NodeFS.rmSync(s.at("gates-red"));

    await refusedShip(/Check phone failed/, "--check", "phone=exit 3");
    // A check named once stays required.
    await refusedShip(/Check phone failed/);

    // One byte of the staged release changes after the build.
    const module = NodePath.join(s.built, "node_modules/fixture-pkg/index.js");
    const good = NodeFS.readFileSync(module);
    const { mtime } = NodeFS.statSync(module);
    NodeFS.writeFileSync(module, Buffer.concat([good.subarray(1), good.subarray(0, 1)]));
    await refusedShip(/changed since it was built:\n.*node_modules/, "--check", "phone=true");
    NodeFS.writeFileSync(module, good);
    NodeFS.utimesSync(module, mtime, mtime);

    const ready = await s.ship();
    NodeAssert.equal(ready.status, 0, ready.text);
    NodeAssert.equal(s.calls().filter((name) => name === "stage").length, 1);

    // The branch moves on after the checks: the OK does not cover it.
    s.git(s.worktree, "commit", "-q", "--allow-empty", "-m", "one more thing");
    const ok = await s.ok("--release", s.env.release);
    NodeAssert.equal(ok.status, 1);
    NodeAssert.match(ok.text, /The branch moved since the checks/);
    // The OK that was just recorded does not carry over to other notes, app or commit.
    const file = NodePath.join(s.dir, "state.json");
    const state = JSON.parse(NodeFS.readFileSync(file, "utf8"));
    state.ready.mainSha = s.git(s.worktree, "rev-parse", "HEAD");
    NodeFS.writeFileSync(file, JSON.stringify(state));
    NodeAssert.match((await s.ship("go")).text, /changed after the OK\. It needs a new OK/);
    NodeAssert.equal(s.armed(), false);
  });
});

NodeTest.test("the app build waits for every gate that works in android/", () => {
  const after = APP_BUILD_AFTER.split(",");
  for (const name of ["gates-linux.json", "gates-linux.scoped.json"]) {
    const file = new URL(`../../../node/${name}`, import.meta.url);
    const inAndroid = JSON.parse(NodeFS.readFileSync(file, "utf8"))
      .filter((gate) => /expo prebuild|gradlew/.test(JSON.stringify(gate)))
      .map((gate) => gate.id);
    NodeAssert.ok(inAndroid.length > 0, `${name}: no gate builds in android/`);
    for (const id of inAndroid) NodeAssert.ok(after.includes(id), `${name}: ${id}`);
  }
});

NodeTest.test("a live record the finisher is still writing is not an outcome yet", (t) => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hbots-live-record-"));
  t.after(() => NodeFS.rmSync(dir, { recursive: true }));
  const ready = { version: "1.2.3", release: "abc", track: "full" };
  const ship = { dir, state: { ready, ok: { armedAt: new Date(0).toISOString() } } };
  const lines = [
    "- **Server release SHA:** `abc`",
    "- **Trunk commit (`trunk`):** `def` (fast-forward pushed: yes)",
    "- **Outcome:** `live_verified` (smokeExit=0)",
    "- **latest.json published:** yes at now",
    "- **Finisher:** `finish.sh`, log `finish.log`",
  ].map((line) => `${line}\n`);
  const seen = lines.map((_, index) => {
    NodeFS.writeFileSync(NodePath.join(dir, "LIVE-RECORD.md"), lines.slice(0, index + 1).join(""));
    return liveRecord({}, ship)?.ok ?? null;
  });
  NodeAssert.deepEqual(seen, [null, null, null, null, true]);
});

NodeTest.test("small rules", () => {
  NodeAssert.ok(newerThan("1.69.0", "1.68.19"));
  NodeAssert.ok(!newerThan("1.68.19", "1.68.19"));
  NodeAssert.ok(!newerThan("1.68.9", "1.68.19"));
  NodeAssert.deepEqual(
    packageDamage(
      [
        "warning: systemd: /var/log/journal (GID mismatch)",
        "backup file: glibc: /etc/locale.gen (SHA256 checksum mismatch)",
        "warning: bash: /usr/bin/bash (No such file or directory)",
        "error: package 'gti' was not found",
      ].join("\n"),
    ),
    [
      "warning: bash: /usr/bin/bash (No such file or directory)",
      "error: package 'gti' was not found",
    ],
  );
  const block = (kind) => `<!-- gate-${kind}:begin x -->\nlines\n<!-- gate-${kind}:end -->`;
  const text = `# 1.2.3\n\nWords.\n\n## Gate evidence\n\n${block("evidence")}\n\n${block("timing")}\n`;
  NodeAssert.equal(withoutEvidence(text), "# 1.2.3\n\nWords.");
  const ready = { version: "1.2.3", track: "full", apk: { file: "a.apk", sha256: "ab" } };
  const args = finisherArgs({ finisherArgs: [] }, { ...ready, notes: "N", androidText: "" }, "/qa");
  NodeAssert.equal(args[args.indexOf("--apk-sha256") + 1], "ab");
  NodeAssert.equal(args[args.indexOf("--android-text") + 1], "N");
  NodeAssert.ok(!args.includes("--server-only"));
});
