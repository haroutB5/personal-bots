import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  discoverClaudeModelSlugs,
  resolveClaudeDiscoveryExecutable,
  scanClaudeModelSlugChunks,
} from "./ClaudeModelDiscovery.ts";

describe("Claude model binary discovery", () => {
  it("finds a bare model slug split across chunks", () => {
    const slugs = scanClaudeModelSlugChunks(["prefix claude-op", "us-5-5 suffix claude-sonnet-5"]);
    assert.deepStrictEqual([...slugs].toSorted(), ["claude-opus-5-5", "claude-sonnet-5"]);
  });

  it("ignores dated, suffixed, and embedded model strings", () => {
    const slugs = scanClaudeModelSlugChunks([
      "claude-haiku-4-5-20251001 ",
      "claude-opus-4-20250514-v1 xclaude-sonnet-5",
    ]);
    assert.deepStrictEqual([...slugs], []);
  });
});

/**
 * A mise layout: `installs/claude/9.9.9/claude` is the real program, `mise` stands in
 * for the mise binary (it answers `which claude` and carries a decoy model id), and
 * `shims/claude` and `command-wrappers/bin/claude` link to it, as mise's do.
 */
const miseFixture = Effect.fn("ClaudeModelDiscovery.test.miseFixture")(function* (options?: {
  readonly whichFails?: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped();
  const realBinary = path.join(root, "installs/claude/9.9.9/claude");
  yield* fs.makeDirectory(path.dirname(realBinary), { recursive: true });
  yield* fs.writeFileString(
    realBinary,
    "#!/bin/sh\n# models: claude-opus-5-6 claude-sonnet-5-6 claude-opus-5-5\n",
  );
  yield* fs.chmod(realBinary, 0o755);
  const latestDirectory = path.join(root, "installs/claude/latest");
  yield* fs.symlink(path.dirname(realBinary), latestDirectory);

  const mise = path.join(root, "bin/mise");
  yield* fs.makeDirectory(path.dirname(mise), { recursive: true });
  yield* fs.writeFileString(
    mise,
    [
      "#!/bin/sh",
      "# decoy: claude-haiku-9-9",
      options?.whichFails
        ? "exit 1"
        : `[ "$1" = which ] && [ "$2" = claude ] && { echo "${path.join(latestDirectory, "claude")}"; exit 0; }`,
      "exit 1",
      "",
    ].join("\n"),
  );
  yield* fs.chmod(mise, 0o755);

  const shim = path.join(root, "shims/claude");
  const wrapper = path.join(root, "command-wrappers/bin/claude");
  for (const link of [shim, wrapper]) {
    yield* fs.makeDirectory(path.dirname(link), { recursive: true });
    yield* fs.symlink(mise, link);
  }
  return {
    root,
    realBinary: yield* fs.realPath(realBinary),
    shim,
    wrapper,
    cachePath: path.join(root, "caches/claude-model-discovery.json"),
  };
});

// mise launchers are Unix symlinks and the fake mise is a shell script.
const onWindows = HostProcess.Platform.defaultValue() === "win32";

it.layer(NodeServices.layer)("Claude model discovery through launchers", (it) => {
  it.effect.skipIf(onWindows)(
    "scans the real Claude binary behind a mise shim or command wrapper, not mise",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const fixture = yield* miseFixture();
        for (const launcher of [fixture.wrapper, fixture.shim]) {
          assert.strictEqual(
            yield* resolveClaudeDiscoveryExecutable({ executablePath: launcher }),
            fixture.realBinary,
          );
          const slugs = yield* discoverClaudeModelSlugs({
            executablePath: launcher,
            cliVersion: "9.9.9",
            cachePath: fixture.cachePath,
          });
          assert.deepStrictEqual(slugs, [
            "claude-opus-5-5",
            "claude-opus-5-6",
            "claude-sonnet-5-6",
          ]);
        }
        // Both launchers share one cache entry, keyed on the real binary.
        const cache = JSON.parse(yield* fs.readFileString(fixture.cachePath)) as {
          entries: ReadonlyArray<{ executablePath: string; slugs: ReadonlyArray<string> }>;
        };
        assert.deepStrictEqual(
          cache.entries.map((entry) => entry.executablePath),
          [fixture.realBinary],
        );
      }).pipe(Effect.scoped),
  );

  it.effect.skipIf(onWindows)("follows plain links to the versioned binary", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fixture = yield* miseFixture();
      const slugs = yield* discoverClaudeModelSlugs({
        executablePath: path.join(fixture.root, "installs/claude/latest/claude"),
        cliVersion: "9.9.9",
        cachePath: fixture.cachePath,
      });
      assert.deepStrictEqual(slugs, ["claude-opus-5-5", "claude-opus-5-6", "claude-sonnet-5-6"]);
    }).pipe(Effect.scoped),
  );

  it.effect.skipIf(onWindows)(
    "finds nothing and never scans mise when mise cannot name the program",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const fixture = yield* miseFixture({ whichFails: true });
        const slugs = yield* discoverClaudeModelSlugs({
          executablePath: fixture.wrapper,
          cliVersion: "9.9.9",
          cachePath: fixture.cachePath,
        });
        assert.deepStrictEqual(slugs, []);
        assert.isFalse(yield* fs.exists(fixture.cachePath));
      }).pipe(Effect.scoped),
  );
});
