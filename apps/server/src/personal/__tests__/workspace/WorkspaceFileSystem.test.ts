// hbots: personal tests for apps/server/src/workspace/WorkspaceFileSystem.test.ts, moved out of upstream's file (phase 3 step 2).
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it, describe, expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../../../config.ts";
import * as VcsDriverRegistry from "../../../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../../../vcs/VcsProcess.ts";
import * as KnownWorkspaces from "../../../workspace/KnownWorkspaces.ts";
import * as WorkspaceEntries from "../../../workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "../../../workspace/WorkspaceFileSystem.ts";
import * as WorkspacePaths from "../../../workspace/WorkspacePaths.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";

const UNKNOWN_WORKSPACE_PREFIX = "t3code-unknown-workspace-";
const layerKnownWorkspacesTest = Layer.mock(KnownWorkspaces.KnownWorkspaces)({
  assertContains: (cwd) =>
    cwd.includes(UNKNOWN_WORKSPACE_PREFIX)
      ? Effect.fail(new KnownWorkspaces.UnknownWorkspaceError({ cwd }))
      : Effect.void,
});

const layerProject = WorkspaceFileSystem.layer.pipe(
  Layer.provide(layerKnownWorkspacesTest),
  Layer.provide(WorkspacePaths.layer),
  Layer.provide(WorkspaceEntries.layer.pipe(Layer.provide(WorkspacePaths.layer))),
);

const layerTest = Layer.empty.pipe(
  Layer.provideMerge(layerProject),
  Layer.provideMerge(WorkspaceEntries.layer.pipe(Layer.provide(WorkspacePaths.layer))),
  Layer.provideMerge(WorkspacePaths.layer),
  Layer.provideMerge(VcsDriverRegistry.layer.pipe(Layer.provide(VcsProcess.layer))),
  Layer.provideMerge(
    ServerConfig.ServerConfig.layerTest(process.cwd(), {
      prefix: "t3-workspace-files-test-",
    }),
  ),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const makeTempDir = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({
    prefix: "t3code-workspace-files-",
  });
});

const writeTextFile = Effect.fn("writeTextFile")(function* (
  cwd: string,
  relativePath: string,
  contents = "",
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const absolutePath = path.join(cwd, relativePath);
  yield* fileSystem
    .makeDirectory(path.dirname(absolutePath), { recursive: true })
    .pipe(Effect.orDie);
  yield* fileSystem.writeFileString(absolutePath, contents).pipe(Effect.orDie);
});

it.layer(layerTest, { excludeTestServices: true })("WorkspaceFileSystemLive", (it) => {
  describe("readFile", () => {
    it.effect("refuses credential files at the lexical path and the real path", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const home = yield* makeTempDir;
        yield* writeTextFile(cwd, ".env", "SECRET=1");
        yield* writeTextFile(cwd, "config/auth.json", "{}");
        yield* writeTextFile(cwd, "bot/userdata/state.sqlite", "db");
        yield* writeTextFile(cwd, "bot/userdata/attachments/ok.txt", "fine");
        yield* writeTextFile(cwd, ".env.example", "SECRET=");
        yield* writeTextFile(home, ".ssh/id_ed25519", "key");

        const readAsHome = (input: { cwd: string; relativePath: string }) =>
          workspaceFileSystem
            .readFile(input)
            .pipe(Effect.provideService(HostProcess.HomeDirectory, home));

        for (const relativePath of [
          ".env",
          "config/auth.json",
          "bot/userdata/state.sqlite",
          path.join(home, ".ssh/id_ed25519"),
          "~/.ssh/id_ed25519",
        ]) {
          const error = yield* readAsHome({ cwd, relativePath }).pipe(Effect.flip);
          expect(error, relativePath).toBeInstanceOf(
            WorkspaceFileSystem.WorkspaceProtectedFileError,
          );
        }

        const attachment = yield* readAsHome({
          cwd,
          relativePath: "bot/userdata/attachments/ok.txt",
        });
        const template = yield* readAsHome({ cwd, relativePath: ".env.example" });
        expect(attachment.contents).toBe("fine");
        expect(template.contents).toBe("SECRET=");
      }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "refuses a harmless-looking symlink that points at a credential file",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const path = yield* Path.Path;
          const fileSystem = yield* FileSystem.FileSystem;
          const cwd = yield* makeTempDir;
          yield* writeTextFile(cwd, "config/auth.json", "{}");
          yield* fileSystem.symlink(
            path.join(cwd, "config", "auth.json"),
            path.join(cwd, "harmless.md"),
          );

          const error = yield* workspaceFileSystem
            .readFile({ cwd, relativePath: "harmless.md" })
            .pipe(Effect.flip);

          expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspaceProtectedFileError);
        }),
    );
  });
});
