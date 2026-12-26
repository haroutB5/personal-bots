// The web client is reused only when nothing that goes into it changed. The fixture's "vp" builds the
// client from apps/web/src, .env and a package, so a wrongly reused client shows up as old content.
import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import { getPaths } from "../lib/paths.mjs";
import { stageRelease } from "../lib/build.mjs";
import { WEB_BUILD_FILE, isWebInput } from "../lib/webBuild.mjs";

const VP = `#!/usr/bin/env node
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
fs.rmSync("apps/web/dist", { recursive: true, force: true });
fs.mkdirSync("apps/web/dist", { recursive: true });
const parts = ["apps/web/src/app.ts", "packages/shared/src/a.ts", ".env"].map((f) => fs.readFileSync(f, "utf8"));
fs.writeFileSync("apps/web/dist/index.html", '<script src="/assets/index-a.js"></script>' + parts.join("") + (process.env.VITE_CHANNEL ?? ""));
fs.appendFileSync(process.env.WEB_BUILDS_LOG, "built\\n");
if (process.env.TOUCH_DURING_BUILD) fs.appendFileSync("apps/web/src/app.ts", "// later\\n");
execFileSync(process.execPath, ["scripts/cli.ts", "build"], { cwd: "apps/server", stdio: "inherit" });
`;
const CLI = `import * as fs from "node:fs";
fs.rmSync("dist", { recursive: true, force: true });
fs.cpSync("../web/dist", "dist/client", { recursive: true });
fs.copyFileSync("src/bin.mjs", "dist/bin.mjs");
fs.writeFileSync("dist/claude-history-worker.mjs", "");
`;

function fixture(t) {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hbots-web-"));
  const repo = NodePath.join(root, "repo");
  const builds = NodePath.join(root, "builds.log");
  const env = { ...process.env };
  process.env.WEB_BUILDS_LOG = builds;
  t.after(() => {
    process.env = env;
    NodeFS.rmSync(root, { recursive: true, force: true });
  });
  const write = (file, text, mode) => {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(repo, file)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(repo, file), text, { mode });
  };
  const git = (...args) => {
    const result = NodeChildProcess.spawnSync(
      "git",
      ["-c", "user.email=t@example.test", "-c", "user.name=t", ...args],
      { cwd: repo, encoding: "utf8" },
    );
    NodeAssert.equal(result.status, 0, result.stderr);
  };
  write(".gitignore", "node_modules\ndist\n.env\n");
  write(".env", "T3CODE_RELAY_URL=https://relay.example.test\nT3CODE_CLERK_PUBLISHABLE_KEY=pk_x\n");
  write("node_modules/.bin/vp", VP, 0o755);
  write("node_modules/.pnpm/lock.yaml", "lock 1\n");
  write("apps/server/node_modules/a.txt", "");
  write("vite.config.ts", "");
  write("apps/web/vite.config.ts", "process.env.APP_VERSION; process.env.PATH;");
  write("apps/web/src/app.ts", "web 1\n");
  write("packages/shared/src/a.ts", "shared 1\n");
  write("apps/server/scripts/cli.ts", CLI);
  write("apps/server/package.json", "{}\n");
  write("apps/server/src/bin.mjs", "// server 1\n");
  write("scripts/personal/app-version.txt", "9.9.9\n");
  write("docs/a.md", "docs 1\n");
  git("init", "-q");
  const commit = (text) => {
    git("add", "-A");
    git("commit", "-qm", text);
  };
  commit("init");
  const paths = getPaths({ home: NodePath.join(root, "home") });
  return {
    repo,
    write,
    commit,
    git,
    paths,
    builds: () => NodeFS.readFileSync(builds, "utf8").trim().split("\n").length,
    stage: (options = {}) =>
      stageRelease({ repoRoot: repo, paths, verifyExternals: false, ...options }),
    page: (staged) =>
      NodeFS.readFileSync(NodePath.join(staged.dir, "dist", "client", "index.html"), "utf8"),
  };
}

NodeTest.test(
  "a server, docs or notes change reuses the web client; the server is built fresh",
  (t) => {
    const f = fixture(t);
    const first = f.stage();
    NodeAssert.equal(first.webReused, false);
    f.write("apps/server/src/bin.mjs", "// server 2\n");
    f.write("docs/a.md", "docs 2\n");
    f.write("scripts/personal/app-version.txt", "9.9.10\n");
    f.commit("server change");
    // What is left in the checkout must not matter, only the staged release does.
    f.write("apps/web/dist/index.html", "left over from something else");
    // Another shell or worktree has another PATH.
    process.env.PATH += ":/another/folder";
    const second = f.stage();
    NodeAssert.equal(second.webReused, true);
    NodeAssert.equal(f.builds(), 1);
    NodeAssert.equal(f.page(second), f.page(first));
    NodeAssert.match(
      NodeFS.readFileSync(NodePath.join(second.dir, "dist", "bin.mjs"), "utf8"),
      /server 2/,
    );
    // The stage's own stamp is the new release's, not the old one's.
    const stamp = NodeFS.readFileSync(
      NodePath.join(second.dir, "dist", "client", "version.txt"),
      "utf8",
    );
    NodeAssert.match(stamp, /version=9\.9\.10/);
    NodeAssert.match(stamp, new RegExp(`release=${second.name}`));
    // A third release can reuse the second one, and the record still names the real builder.
    f.write("docs/a.md", "docs 3\n");
    f.commit("docs");
    NodeFS.rmSync(first.dir, { recursive: true });
    const third = f.stage();
    NodeAssert.equal(third.webReused, true);
    const record = JSON.parse(
      NodeFS.readFileSync(NodePath.join(third.dir, WEB_BUILD_FILE), "utf8"),
    );
    NodeAssert.equal(record.builtBy, first.name);
  },
);

NodeTest.test("every kind of changed input builds the web client again", (t) => {
  const f = fixture(t);
  f.stage();
  let expected = 1;
  const rebuilds = (what, change) => {
    change();
    const staged = f.stage();
    expected += 1;
    NodeAssert.equal(staged.webReused, false, what);
    NodeAssert.equal(f.builds(), expected, what);
    return f.page(staged);
  };
  const committed = (file, text) => () => {
    f.write(file, text);
    f.commit(file);
  };
  NodeAssert.match(rebuilds("web source", committed("apps/web/src/app.ts", "web 2\n")), /web 2/);
  NodeAssert.match(
    rebuilds("a package", committed("packages/shared/src/a.ts", "shared 2\n")),
    /shared 2/,
  );
  rebuilds("a folder nobody listed", committed("new-folder/x.txt", "x"));
  rebuilds("a manifest the licence list reads", committed("apps/server/package.json", '{"a":1}\n'));
  rebuilds("the version tag", () => f.git("tag", "v1.2.3"));
  rebuilds("installed packages", () => f.write("node_modules/.pnpm/lock.yaml", "lock 2\n"));
  NodeAssert.match(
    rebuilds("public config", () =>
      f.write(
        ".env",
        "T3CODE_RELAY_URL=https://relay2.example.test\nT3CODE_CLERK_PUBLISHABLE_KEY=pk_x\n",
      ),
    ),
    /relay2/,
  );
  NodeAssert.match(
    rebuilds("a build variable", () => (process.env.VITE_CHANNEL = "nightly")),
    /nightly/,
  );
  rebuilds("a variable the config reads", () => (process.env.APP_VERSION = "7"));
  const sameKey = f.stage();
  NodeAssert.equal(sameKey.webReused, true, "and with nothing changed it is reused again");
});

NodeTest.test("an unsure or damaged case builds, and never leaves a record to reuse", (t) => {
  const f = fixture(t);
  const first = f.stage();
  const recordOf = (staged) => NodeFS.existsSync(NodePath.join(staged.dir, WEB_BUILD_FILE));

  f.write("apps/web/src/new.ts", "not committed\n");
  const untracked = f.stage();
  NodeAssert.equal(untracked.webReused, false);
  NodeAssert.equal(recordOf(untracked), false);
  f.commit("new file");

  process.env.TOUCH_DURING_BUILD = "1";
  const moved = f.stage();
  delete process.env.TOUCH_DURING_BUILD;
  NodeAssert.equal(recordOf(moved), false, "an input changed while it was built");
  f.commit("later");

  const good = f.stage();
  NodeAssert.equal(recordOf(good), true);
  NodeFS.appendFileSync(NodePath.join(good.dir, "dist", "client", "index.html"), "bit flip");
  f.write("docs/a.md", "docs 2\n");
  f.commit("docs");
  const afterDamage = f.stage();
  NodeAssert.equal(afterDamage.webReused, false);
  NodeAssert.doesNotMatch(f.page(afterDamage), /bit flip/);

  NodeAssert.equal(f.stage({ rebuildWeb: true }).webReused, false);
  NodeAssert.equal(first.webReused, false);
});

NodeTest.test("unknown paths are inputs, only listed folders are not", () => {
  for (const file of ["apps/web/a", "packages/x/y", "apps/new-app/a", "scripts/lib/a", "patches/a"])
    NodeAssert.equal(isWebInput(file), true, file);
  for (const file of ["apps/server/src/a.ts", "docs/a", "scripts/personal/notes/1.md"])
    NodeAssert.equal(isWebInput(file), false, file);
});
