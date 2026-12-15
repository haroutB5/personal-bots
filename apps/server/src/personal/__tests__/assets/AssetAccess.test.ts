// hbots: personal tests for assets/AssetAccess.test.ts, moved out of upstream's file (phase 3 step 2).
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeFSP from "node:fs/promises";
import {
  AssetPreviewTypeValidationError,
  AssetResource,
  MessageId,
  type OrchestrationV2ConversationMessage,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import { HttpClientRequest, HttpClientResponse, HttpRouter, HttpServerResponse } from "effect/http";
import { vi } from "vite-plus/test";

import * as AssetSigner from "../../../assets/AssetSigner.ts";
import * as WorkspacePreviewRevisions from "../../../assets/WorkspacePreviewRevisions.ts";
import * as ServerSecretStore from "../../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../../config.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ProjectFaviconResolver from "../../../project/ProjectFaviconResolver.ts";
import * as T3ProjectFileLoader from "../../../project/T3ProjectFileLoader.ts";
import * as WorkspacePaths from "../../../workspace/WorkspacePaths.ts";
import { assetFileResponse, layerAssetRoute } from "../../../http.ts";
import { ASSET_ROUTE_PREFIX, issueAssetUrl, resolveAsset } from "../../../assets/AssetAccess.ts";
import * as NativeAppIconResolver from "../../../assets/NativeAppIconResolver.ts";
import * as RepositoryIdentityResolver from "../../../project/RepositoryIdentityResolver.ts";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import { fakeSourceControlDriverInstance } from "@t3tools/source-control-testing/fakeSourceControlDriver";
import * as HttpClient from "effect/http/HttpClient";
import * as BuiltInDrivers from "../../../sourceControl/builtInDrivers.ts";
import { sourceControlDefinitions } from "../../../sourceControl/sourceControlDefinitions.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFSP>();
  return { ...actual, open: vi.fn(actual.open), realpath: vi.fn(actual.realpath) };
});

const layerConfig = ServerConfig.ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-asset-access-test-",
});
const screenshotPng = new Uint8Array(24);
screenshotPng.set([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52,
]);
new DataView(screenshotPng.buffer).setUint32(16, 390);
new DataView(screenshotPng.buffer).setUint32(20, 844);
const screenshotItem = {
  id: TurnItemId.make("tool-screenshot"),
  type: "dynamic_tool" as const,
  threadId: ThreadId.make("thread-1"),
  runId: null,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: "completed" as const,
  title: null,
  toolName: "mcp__t3-code__device_screenshot",
  input: { deviceId: "phone" },
  output: {
    content: [
      {
        type: "image",
        source: {
          type: "base64",
          media_type: "image/png",
          data: Buffer.from(screenshotPng).toString("base64"),
        },
      },
    ],
  },
  startedAt: DateTime.makeUnsafe("2026-10-05T00:00:00.000Z"),
  completedAt: DateTime.makeUnsafe("2026-10-05T00:00:01.000Z"),
  updatedAt: DateTime.makeUnsafe("2026-10-05T00:00:01.000Z"),
};

const oversizedScreenshotItem = {
  ...screenshotItem,
  id: TurnItemId.make("tool-screenshot-oversized"),
  output: {
    content: [
      {
        type: "image",
        source: { type: "base64", media_type: "image/png", data: "A".repeat(14 * 1024 * 1024) },
      },
    ],
  },
};

const messageFixtures = new Map<string, OrchestrationV2ConversationMessage>();
const messageKey = (threadId: string, messageId: string) => `${threadId}:${messageId}`;

const conversationMessage = (input: {
  readonly id: string;
  readonly threadId: string;
  readonly role: "user" | "assistant" | "system";
  readonly text: string;
}): OrchestrationV2ConversationMessage => ({
  id: MessageId.make(input.id),
  threadId: ThreadId.make(input.threadId),
  runId: null,
  nodeId: null,
  role: input.role,
  text: input.text,
  createdBy: "agent",
  creationSource: "provider",
  attachments: [],
  streaming: false,
  createdAt: DateTime.makeUnsafe("2026-10-05T00:00:00.000Z"),
  updatedAt: DateTime.makeUnsafe("2026-10-05T00:00:00.000Z"),
});

const gitHubMedia = sourceControlDefinitions.mediaUrl(
  "https://raw.githubusercontent.com/owner/repo/main/shot.png",
)!.definition;

/** Only GitHub's driver, as with TanStack Source's feature flag off (the default). */
const gitHubMediaDriver = (respond: (url: string) => Response, upstreamMillis = () => 0) =>
  Layer.succeed(
    BuiltInDrivers.SourceControlDrivers,
    BuiltInDrivers.fromInstances([
      fakeSourceControlDriverInstance(gitHubMedia.kind, {
        pullRequests: null,
        fetchMedia: (request) =>
          TestClock.adjust(upstreamMillis()).pipe(
            Effect.andThen(
              Effect.sync(() =>
                HttpClientResponse.fromWeb(
                  HttpClientRequest.get(request.url),
                  respond(request.url),
                ),
              ),
            ),
          ),
      }),
    ]),
  );

const layerTest = Layer.mergeAll(
  NodeHttpPlatform.layer,
  gitHubMediaDriver(() => new Response(null, { status: 404 })),
  Layer.mock(Orchestrator.OrchestratorV2)({
    getTurnItem: ({ itemId }) =>
      Effect.succeed(
        itemId === screenshotItem.id
          ? screenshotItem
          : itemId === oversizedScreenshotItem.id
            ? oversizedScreenshotItem
            : null,
      ),
    getMessage: ({ threadId, messageId }) =>
      Effect.succeed(messageFixtures.get(messageKey(threadId, messageId)) ?? null),
  }),
  layerConfig,
  WorkspacePaths.layer,
  ProjectFaviconResolver.layer.pipe(
    Layer.provide(WorkspacePaths.layer),
    Layer.provide(T3ProjectFileLoader.layer),
  ),
  NativeAppIconResolver.layer.pipe(Layer.provide(layerConfig)),
  AssetSigner.layer.pipe(
    Layer.provideMerge(ServerSecretStore.layer.pipe(Layer.provide(layerConfig))),
  ),
  WorkspacePreviewRevisions.layer,
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

describe("AssetAccess", () => {
  it.effect("refuses credential files for every resource that reads the host", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-host-secret-" });
      const cwd = path.join(home, "work");
      yield* fs.makeDirectory(cwd);
      yield* fs.makeDirectory(path.join(home, ".ssh"));
      yield* fs.writeFileString(path.join(home, ".ssh", "id_rsa"), "key");
      yield* fs.writeFileString(path.join(cwd, ".env"), "SECRET=1");
      yield* fs.writeFileString(path.join(cwd, "bot-token.png"), "png");
      if (symlinksSupported) {
        yield* fs.symlink(
          path.join(home, ".ssh", "id_rsa"),
          path.join(home, "harmless-report.pdf"),
        );
      }

      const issueAsHome = (resource: AssetResource) =>
        issueAssetUrl({ resource, workspaceRoot: cwd }).pipe(
          Effect.provideService(HostProcess.HomeDirectory, home),
        );

      const requested = [
        ".ssh/id_rsa",
        "~/.ssh/id_rsa",
        "bot-token.png",
        "work/.env",
        ...(symlinksSupported ? ["harmless-report.pdf"] : []),
      ];
      for (const requestedPath of requested) {
        for (const resource of [
          { _tag: "host-file", cwd, path: requestedPath, disposition: "download" },
          { _tag: "host-file", cwd, path: requestedPath, disposition: "inline" },
          {
            _tag: "media-file",
            threadId: ThreadId.make("thread-1"),
            path: path.join(home, requestedPath),
          },
          {
            _tag: "draft-workspace-file",
            cwd,
            path: requestedPath.startsWith("~") ? requestedPath : path.join(home, requestedPath),
          },
        ] as const) {
          const error = yield* issueAsHome(resource).pipe(Effect.flip);
          expect(error._tag, `${resource._tag} ${requestedPath}`).toBe("AssetProtectedFileError");
        }
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("serves a host file as a download while inline previews keep their type gate", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-host-download-" });
      const cwd = path.join(home, "work");
      yield* fs.makeDirectory(cwd);
      yield* fs.writeFileString(path.join(home, "data.bin"), "bytes");
      yield* fs.writeFileString(path.join(home, "page.html"), "<script>alert(1)</script>");

      const issueAsHome = (name: string, disposition: "inline" | "download") =>
        issueAssetUrl({
          resource: { _tag: "host-file", cwd, path: name, disposition },
        }).pipe(Effect.provideService(HostProcess.HomeDirectory, home));

      const download = yield* issueAsHome("data.bin", "download");
      expect(download.sourcePath).toBe(path.join(yield* fs.realPath(home), "data.bin"));
      const token = download.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length).split("/")[0]!;
      expect(yield* resolveAsset(token, "data.bin")).toMatchObject({
        kind: "file",
        download: true,
        fileName: "data.bin",
      });

      const inline = yield* issueAsHome("data.bin", "inline").pipe(Effect.flip);
      expect(inline).toBeInstanceOf(AssetPreviewTypeValidationError);

      const html = yield* issueAsHome("page.html", "download");
      const htmlToken = html.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length).split("/")[0]!;
      expect(yield* resolveAsset(htmlToken, "page.html")).toMatchObject({ download: true });

      const missing = yield* issueAsHome("nope.bin", "download").pipe(Effect.flip);
      expect(missing._tag).toBe("AssetWorkspaceAssetNotFoundError");
    }).pipe(Effect.provide(layerTest)),
  );
});

describe("message-file grant", () => {
  const issueAs = (
    resource: AssetResource,
    input: { readonly cwd: string; readonly home: string },
  ) =>
    issueAssetUrl({ resource, workspaceRoot: input.cwd }).pipe(
      Effect.provideService(HostProcess.HomeDirectory, input.home),
    );

  const messageFile = (
    input: {
      readonly threadId?: string;
      readonly messageId?: string;
      readonly path: string;
      readonly disposition?: "inline" | "download";
    } = { path: "docs/plan.md" },
  ) =>
    ({
      _tag: "message-file",
      threadId: ThreadId.make(input.threadId ?? "thread-1"),
      messageId: MessageId.make(input.messageId ?? "message-1"),
      path: input.path,
      disposition: input.disposition ?? "download",
    }) satisfies AssetResource;

  const useMessages = (messages: ReadonlyArray<OrchestrationV2ConversationMessage>) => {
    messageFixtures.clear();
    for (const message of messages) {
      messageFixtures.set(messageKey(message.threadId, message.id), message);
    }
  };

  it.effect("serves a file linked in an assistant message as a download", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-message-file-" });
      const cwd = path.join(home, "work");
      yield* fs.makeDirectory(path.join(cwd, "docs"), { recursive: true });
      yield* fs.writeFileString(path.join(cwd, "docs", "plan.md"), "the plan");
      useMessages([
        conversationMessage({
          id: "message-1",
          threadId: "thread-1",
          role: "assistant",
          text: "Here is [the plan](docs/plan.md) for review.",
        }),
      ]);

      const issued = yield* issueAs(messageFile(), { cwd, home });
      expect(issued.sourcePath).toBe(path.join(yield* fs.realPath(cwd), "docs", "plan.md"));
      const token = issued.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length).split("/")[0]!;
      expect(yield* resolveAsset(token, "plan.md")).toMatchObject({
        kind: "file",
        download: true,
        fileName: "plan.md",
      });
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("serves a byte range of a file linked in an assistant message", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-message-file-range-" });
      const cwd = path.join(home, "work");
      yield* fs.makeDirectory(cwd);
      yield* fs.writeFileString(path.join(cwd, "plan.md"), "the plan");
      useMessages([
        conversationMessage({
          id: "message-1",
          threadId: "thread-1",
          role: "assistant",
          text: "Here is [the plan](plan.md) for review.",
        }),
      ]);

      const issued = yield* issueAs(messageFile({ path: "plan.md" }), { cwd, home });
      const token = issued.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length).split("/")[0]!;
      const asset = yield* resolveAsset(token, "plan.md");
      if (asset?.kind !== "file") throw new Error("Expected a resolved message file");

      const response = HttpServerResponse.toWeb(yield* assetFileResponse(asset, "bytes=0-4"));
      expect(response.status).toBe(206);
      expect(response.headers.get("content-length")).toBe("5");
      expect(response.headers.get("content-range")).toBe("bytes 0-4/8");
      expect(yield* Effect.promise(() => response.text())).toBe("the p");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("serves a tilde path and an image linked in an assistant message", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-message-file-home-" });
      const cwd = path.join(home, "work");
      yield* fs.makeDirectory(cwd);
      yield* fs.writeFileString(path.join(home, "notes.md"), "notes");
      yield* fs.writeFile(path.join(cwd, "shot.png"), screenshotPng);
      useMessages([
        conversationMessage({
          id: "message-1",
          threadId: "thread-1",
          role: "assistant",
          text: "Notes in `~/notes.md`, shot in [shot](shot.png).",
        }),
      ]);

      const notes = yield* issueAs(messageFile({ path: "~/notes.md" }), { cwd, home });
      expect(notes.sourcePath).toBe(path.join(yield* fs.realPath(home), "notes.md"));
      const shot = yield* issueAs(messageFile({ path: "shot.png", disposition: "inline" }), {
        cwd,
        home,
      });
      expect(shot.imageDimensions).toMatchObject({ width: 390, height: 844 });
      const token = shot.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length).split("/")[0]!;
      expect(yield* resolveAsset(token, "shot.png")).toMatchObject({
        kind: "file",
        mimeType: "image/png",
      });
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("refuses a path the message does not link", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-message-file-unlinked-" });
      const cwd = path.join(home, "work");
      yield* fs.makeDirectory(cwd);
      yield* fs.writeFileString(path.join(cwd, "plan.md"), "plan");
      yield* fs.writeFileString(path.join(cwd, "other.md"), "other");
      useMessages([
        conversationMessage({
          id: "message-1",
          threadId: "thread-1",
          role: "assistant",
          text: "Here is [the plan](plan.md).",
        }),
      ]);

      const error = yield* issueAs(messageFile({ path: "other.md" }), { cwd, home }).pipe(
        Effect.flip,
      );
      expect(error._tag).toBe("AssetWorkspaceAssetNotFoundError");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("refuses a path linked only by a user or system message", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-message-file-role-" });
      const cwd = path.join(home, "work");
      yield* fs.makeDirectory(cwd);
      yield* fs.writeFileString(path.join(cwd, "plan.md"), "plan");

      for (const role of ["user", "system"] as const) {
        useMessages([
          conversationMessage({
            id: "message-1",
            threadId: "thread-1",
            role,
            text: "Here is [the plan](plan.md).",
          }),
        ]);
        const error = yield* issueAs(messageFile({ path: "plan.md" }), { cwd, home }).pipe(
          Effect.flip,
        );
        expect(error._tag, role).toBe("AssetWorkspaceAssetNotFoundError");
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("refuses a message that belongs to another thread", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-message-file-thread-" });
      const cwd = path.join(home, "work");
      yield* fs.makeDirectory(cwd);
      yield* fs.writeFileString(path.join(cwd, "plan.md"), "plan");
      useMessages([
        conversationMessage({
          id: "message-2",
          threadId: "thread-2",
          role: "assistant",
          text: "Here is [the plan](plan.md).",
        }),
      ]);

      const error = yield* issueAs(messageFile({ path: "plan.md" }), { cwd, home }).pipe(
        Effect.flip,
      );
      expect(error._tag).toBe("AssetWorkspaceAssetNotFoundError");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("refuses a protected path even when the message links it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-message-file-protected-" });
      const cwd = path.join(home, "work");
      yield* fs.makeDirectory(path.join(home, ".ssh"), { recursive: true });
      yield* fs.makeDirectory(cwd);
      yield* fs.writeFileString(path.join(home, ".ssh", "config"), "Host *");
      useMessages([
        conversationMessage({
          id: "message-1",
          threadId: "thread-1",
          role: "assistant",
          text: "Config: [ssh](~/.ssh/config).",
        }),
      ]);

      const error = yield* issueAs(messageFile({ path: "~/.ssh/config" }), { cwd, home }).pipe(
        Effect.flip,
      );
      expect(error._tag).toBe("AssetProtectedFileError");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("refuses a keyring or a shell history the message links", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-message-file-secret-" });
      const cwd = path.join(home, "work");
      yield* fs.makeDirectory(path.join(home, ".local", "share", "keyrings"), { recursive: true });
      yield* fs.makeDirectory(cwd);
      yield* fs.writeFileString(
        path.join(home, ".local", "share", "keyrings", "login.keyring"),
        "k",
      );
      yield* fs.writeFileString(path.join(home, ".bash_history"), "history");
      useMessages([
        conversationMessage({
          id: "message-1",
          threadId: "thread-1",
          role: "assistant",
          text: "Keyring: [login](~/.local/share/keyrings/login.keyring), history: [bash](~/.bash_history).",
        }),
      ]);

      for (const requested of ["~/.local/share/keyrings/login.keyring", "~/.bash_history"]) {
        const error = yield* issueAs(messageFile({ path: requested }), { cwd, home }).pipe(
          Effect.flip,
        );
        expect(error._tag, requested).toBe("AssetProtectedFileError");
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("refuses a traversal variant of a linked path", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-message-file-traversal-" });
      const cwd = path.join(home, "work");
      yield* fs.makeDirectory(path.join(cwd, "docs"), { recursive: true });
      yield* fs.makeDirectory(path.join(home, ".ssh"), { recursive: true });
      yield* fs.writeFileString(path.join(cwd, "docs", "plan.md"), "plan");
      yield* fs.writeFileString(path.join(home, ".ssh", "config"), "Host *");
      useMessages([
        conversationMessage({
          id: "message-1",
          threadId: "thread-1",
          role: "assistant",
          text: "Here is [the plan](docs/plan.md).",
        }),
      ]);

      for (const requested of [
        "docs/../.ssh/config",
        "./docs/plan.md",
        "docs/plan.md/../../.ssh/config",
      ]) {
        const error = yield* issueAs(messageFile({ path: requested }), { cwd, home }).pipe(
          Effect.flip,
        );
        expect(error._tag, requested).toBe("AssetWorkspaceAssetNotFoundError");
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("stops serving a file once the message no longer links it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-message-file-edited-" });
      const cwd = path.join(home, "work");
      yield* fs.makeDirectory(cwd);
      yield* fs.writeFileString(path.join(cwd, "plan.md"), "plan");
      useMessages([
        conversationMessage({
          id: "message-1",
          threadId: "thread-1",
          role: "assistant",
          text: "Here is [the plan](plan.md).",
        }),
      ]);

      const issued = yield* issueAs(messageFile({ path: "plan.md" }), { cwd, home });
      const token = issued.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length).split("/")[0]!;
      expect(yield* resolveAsset(token, "plan.md")).toMatchObject({ kind: "file" });

      useMessages([
        conversationMessage({
          id: "message-1",
          threadId: "thread-1",
          role: "assistant",
          text: "The link is gone.",
        }),
      ]);
      expect(yield* resolveAsset(token, "plan.md")).toBeNull();
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "serves Antigravity brain artifacts linked with markdown image syntax and refuses sibling state",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-message-file-agy-brain-" });
        const cwd = path.join(home, "work");
        const acpDir = path.join(
          home,
          ".personal-bots",
          "dev",
          "userdata",
          "providers",
          "antigravity",
          "ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32",
          "antigravity-acp",
        );
        const shotDir = path.join(
          acpDir,
          "brain",
          "156330c8-7692-4d44-91e9-812f7e5ba0e1",
          "scratch",
          "verify-shots",
        );
        const sysDir = path.join(
          acpDir,
          "brain",
          "156330c8-7692-4d44-91e9-812f7e5ba0e1",
          ".system_generated",
          "logs",
        );
        yield* fs.makeDirectory(cwd);
        yield* fs.makeDirectory(shotDir, { recursive: true });
        yield* fs.makeDirectory(sysDir, { recursive: true });
        const shotPath = path.join(shotDir, "v08-drawer.png");
        const transcriptPath = path.join(sysDir, "transcript.jsonl");
        const oauthTokenPath = path.join(acpDir, "antigravity-oauth-token");
        // Minimal valid 1x1 PNG header so inline preview validation and dimension reading succeed.
        yield* fs.writeFile(
          shotPath,
          Uint8Array.from([
            0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48,
            0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00,
            0x00, 0x1f, 0x15, 0xc4, 0x89,
          ]),
        );
        yield* fs.writeFileString(transcriptPath, "{}");
        yield* fs.writeFileString(oauthTokenPath, "{}");
        useMessages([
          conversationMessage({
            id: "message-1",
            threadId: "thread-1",
            role: "assistant",
            text: `![Drawer](${shotPath})\n[log](${transcriptPath})\n[tok](${oauthTokenPath})`,
          }),
        ]);

        const issued = yield* issueAs(messageFile({ path: shotPath, disposition: "inline" }), {
          cwd,
          home,
        });
        expect(issued.imageDimensions).toEqual({ width: 1, height: 1 });
        const token = issued.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length).split("/")[0]!;
        expect(yield* resolveAsset(token, "v08-drawer.png")).toMatchObject({ kind: "file" });

        for (const denied of [transcriptPath, oauthTokenPath]) {
          const error = yield* issueAs(messageFile({ path: denied }), { cwd, home }).pipe(
            Effect.flip,
          );
          expect(error._tag, denied).toBe("AssetProtectedFileError");
        }
      }).pipe(Effect.provide(layerTest)),
  );
});

describe("message-file video", () => {
  const issueAs = (
    resource: AssetResource,
    input: { readonly cwd: string; readonly home: string },
  ) =>
    issueAssetUrl({ resource, workspaceRoot: input.cwd }).pipe(
      Effect.provideService(HostProcess.HomeDirectory, input.home),
    );

  const inlineVideo = (path: string) =>
    ({
      _tag: "message-file",
      threadId: ThreadId.make("thread-1"),
      messageId: MessageId.make("message-1"),
      path,
      disposition: "inline",
    }) satisfies AssetResource;

  const useAssistantText = (text: string) => {
    messageFixtures.clear();
    const message = conversationMessage({
      id: "message-1",
      threadId: "thread-1",
      role: "assistant",
      text,
    });
    messageFixtures.set(messageKey(message.threadId, message.id), message);
  };

  const splitUrl = (relativeUrl: string) => {
    const suffix = relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length);
    const separator = suffix.indexOf("/");
    return { token: suffix.slice(0, separator), fileName: suffix.slice(separator + 1) };
  };

  // A stand-in clip: the server streams bytes and never decodes them.
  const clipBytes = Uint8Array.from({ length: 1000 }, (_, index) => index % 251);

  const setUp = (name = "closecall.mp4") =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-message-video-" });
      const cwd = path.join(home, "work");
      yield* fs.makeDirectory(path.join(cwd, "qa"), { recursive: true });
      yield* fs.writeFile(path.join(cwd, "qa", name), clipBytes);
      useAssistantText(`The replay: [clip](qa/${name}).`);
      return { home, cwd, path };
    });

  it.effect("streams a linked mp4 inline in byte ranges so the player can seek", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { home, cwd, path } = yield* setUp();
      const issued = yield* issueAs(inlineVideo("qa/closecall.mp4"), { cwd, home });
      // The capability lives in a signed path segment; no session token is part of the URL.
      const parsed = new URL(issued.relativeUrl, "http://phone.invalid");
      expect(parsed.pathname.startsWith(`${ASSET_ROUTE_PREFIX}/`)).toBe(true);
      expect(parsed.search).toBe("");
      expect(parsed.hash).toBe("");
      const { token, fileName } = splitUrl(issued.relativeUrl);
      expect(fileName).toBe("closecall.mp4");
      const asset = yield* resolveAsset(token, fileName);
      expect(asset).toMatchObject({
        kind: "file",
        path: path.join(yield* fs.realPath(cwd), "qa", "closecall.mp4"),
      });
      if (asset?.kind !== "file") throw new Error("Expected a resolved message video");
      expect("download" in asset ? asset.download : undefined).not.toBe(true);

      // Each request resolves its own link and opens its own file handle, as the route does.
      const serve = (range?: string, ifRange?: string, method: "GET" | "HEAD" = "GET") =>
        Effect.gen(function* () {
          const fresh = yield* resolveAsset(token, fileName);
          if (fresh?.kind !== "file") throw new Error("Expected the link to resolve again");
          return HttpServerResponse.toWeb(yield* assetFileResponse(fresh, range, ifRange, method));
        });
      const bytesOf = (response: Response) =>
        Effect.promise(() => response.arrayBuffer()).pipe(
          Effect.map((buffer) => Array.from(new Uint8Array(buffer))),
        );

      const first = yield* serve("bytes=0-");
      expect(first.status).toBe(206);
      expect(first.headers.get("content-type")).toBe("video/mp4");
      expect(first.headers.get("accept-ranges")).toBe("bytes");
      expect(first.headers.get("content-range")).toBe("bytes 0-999/1000");
      expect(first.headers.get("cache-control")).toBe("private, no-store");
      expect(first.headers.get("content-disposition") ?? "").not.toContain("attachment");
      expect(yield* bytesOf(first)).toEqual(Array.from(clipBytes));

      const seek = yield* serve("bytes=500-599");
      expect(seek.status).toBe(206);
      expect(seek.headers.get("content-length")).toBe("100");
      expect(seek.headers.get("content-range")).toBe("bytes 500-599/1000");
      expect(yield* bytesOf(seek)).toEqual(Array.from(clipBytes.slice(500, 600)));

      const tail = yield* serve("bytes=-10");
      expect(tail.status).toBe(206);
      expect(tail.headers.get("content-range")).toBe("bytes 990-999/1000");
      expect(yield* bytesOf(tail)).toEqual(Array.from(clipBytes.slice(990)));

      const pastEnd = yield* serve("bytes=5000-");
      expect(pastEnd.status).toBe(416);
      expect(pastEnd.headers.get("content-range")).toBe("bytes */1000");

      // One byte, an end past the file (clamped), and a malformed header (the whole file).
      const oneByte = yield* serve("bytes=0-0");
      expect(oneByte.status).toBe(206);
      expect(oneByte.headers.get("content-range")).toBe("bytes 0-0/1000");
      expect(yield* bytesOf(oneByte)).toEqual([clipBytes[0]]);
      const clamped = yield* serve("bytes=900-5000");
      expect(clamped.status).toBe(206);
      expect(clamped.headers.get("content-range")).toBe("bytes 900-999/1000");
      expect(yield* bytesOf(clamped)).toEqual(Array.from(clipBytes.slice(900)));
      for (const malformed of ["bytes=abc", "items=0-9", "bytes=9-1"]) {
        const response = yield* serve(malformed);
        expect(response.status, malformed).toBe(200);
        expect(response.headers.get("content-length"), malformed).toBe("1000");
        yield* bytesOf(response);
      }

      const whole = yield* serve();
      expect(whole.status).toBe(200);
      expect(whole.headers.get("content-length")).toBe("1000");
      expect(yield* bytesOf(whole)).toEqual(Array.from(clipBytes));

      // The preview sheet reads the size with HEAD before it mounts the player.
      const head = yield* serve(undefined, undefined, "HEAD");
      expect(head.status).toBe(200);
      expect(head.headers.get("content-length")).toBe("1000");
      expect(head.headers.get("accept-ranges")).toBe("bytes");
      expect(yield* bytesOf(head)).toEqual([]);

      // An If-Range the server cannot validate falls back to the whole file.
      const conditional = yield* serve("bytes=0-9", '"stale"');
      expect(conditional.status).toBe(200);
      expect(conditional.headers.get("content-length")).toBe("1000");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("labels mov, m4v and webm clips with playable video types", () =>
    Effect.gen(function* () {
      for (const [name, mimeType] of [
        ["clip.mov", "video/quicktime"],
        // ExoPlayer sniffs the container; m4v is an mp4 file.
        ["clip.m4v", "video/mp4"],
        ["clip.webm", "video/webm"],
      ] as const) {
        const { home, cwd } = yield* setUp(name);
        const issued = yield* issueAs(inlineVideo(`qa/${name}`), { cwd, home });
        const { token, fileName } = splitUrl(issued.relativeUrl);
        const asset = yield* resolveAsset(token, fileName);
        if (asset?.kind !== "file") throw new Error(`Expected ${name} to resolve`);
        const response = HttpServerResponse.toWeb(yield* assetFileResponse(asset, "bytes=0-1"));
        expect(response.status, name).toBe(206);
        expect(response.headers.get("content-type"), name).toBe(mimeType);
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("refuses a tampered, renamed or expired video link", () =>
    Effect.gen(function* () {
      const { home, cwd } = yield* setUp();
      const issued = yield* issueAs(inlineVideo("qa/closecall.mp4"), { cwd, home });
      const { token, fileName } = splitUrl(issued.relativeUrl);
      expect(yield* resolveAsset(token, fileName)).not.toBeNull();
      expect(yield* resolveAsset(`${token}x`, fileName)).toBeNull();
      expect(yield* resolveAsset(token, "other.mp4")).toBeNull();
      expect(yield* resolveAsset(token, `../${fileName}`)).toBeNull();
      const [payload, signature] = token.split(".");
      const claims = JSON.parse(Buffer.from(payload!, "base64url").toString("utf8"));
      claims.path = String(claims.path).replace("closecall.mp4", "secret.mp4");
      const forged = `${Buffer.from(JSON.stringify(claims)).toString("base64url")}.${signature}`;
      expect(yield* resolveAsset(forged, fileName)).toBeNull();

      yield* TestClock.adjust("61 minutes");
      expect(yield* resolveAsset(token, fileName)).toBeNull();
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("refuses a video the message does not link, outside paths and protected files", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { home, cwd, path } = yield* setUp();
      yield* fs.writeFile(path.join(cwd, "qa", "private.mp4"), clipBytes);
      yield* fs.makeDirectory(path.join(home, ".ssh"), { recursive: true });
      yield* fs.writeFile(path.join(home, ".ssh", "leak.mp4"), clipBytes);
      useAssistantText("The replay: [clip](qa/closecall.mp4), and a key [file](~/.ssh/leak.mp4).");

      const unlinked = yield* issueAs(inlineVideo("qa/private.mp4"), { cwd, home }).pipe(
        Effect.flip,
      );
      expect(unlinked._tag).toBe("AssetWorkspaceAssetNotFoundError");

      const protectedFile = yield* issueAs(inlineVideo("~/.ssh/leak.mp4"), { cwd, home }).pipe(
        Effect.flip,
      );
      expect(protectedFile._tag).toBe("AssetProtectedFileError");

      // The grant is the exact string an assistant linked. A `..` the bot wrote itself is served only
      // where it lands on an allowed file; one that lands on a protected file is refused (either error), and a
      // variant of a linked path that the message does not contain is refused.
      useAssistantText(
        "The replay: [clip](qa/closecall.mp4), [same](qa/../qa/private.mp4), [key](qa/../../.ssh/leak.mp4).",
      );
      const linkedDots = yield* issueAs(inlineVideo("qa/../qa/private.mp4"), { cwd, home });
      expect(linkedDots.sourcePath).toBe(path.join(yield* fs.realPath(cwd), "qa", "private.mp4"));
      const escapeToKey = yield* issueAs(inlineVideo("qa/../../.ssh/leak.mp4"), {
        cwd,
        home,
      }).pipe(Effect.flip);
      expect(["AssetProtectedFileError", "AssetWorkspaceAssetNotFoundError"]).toContain(
        escapeToKey._tag,
      );
      for (const variant of [
        "qa/./closecall.mp4",
        "qa/x/../closecall.mp4",
        "./qa/closecall.mp4",
        "../work/qa/closecall.mp4",
        "qa/closecall.mp4/../private.mp4",
      ]) {
        const error = yield* issueAs(inlineVideo(variant), { cwd, home }).pipe(Effect.flip);
        expect(error._tag, variant).toBe("AssetWorkspaceAssetNotFoundError");
      }
      const outside = yield* fs.makeTempDirectoryScoped({ prefix: "t3-message-video-outside-" });
      yield* fs.writeFile(path.join(outside, "elsewhere.mp4"), clipBytes);
      // A path outside the workspace and home that no message links is refused too.
      const unlinkedOutside = yield* issueAs(inlineVideo(path.join(outside, "elsewhere.mp4")), {
        cwd,
        home,
      }).pipe(Effect.flip);
      expect(unlinkedOutside._tag).toBe("AssetWorkspaceAssetNotFoundError");

      // A link that stops being in the message stops being served, even with a live URL.
      useAssistantText("The replay: [clip](qa/closecall.mp4).");
      const issued = yield* issueAs(inlineVideo("qa/closecall.mp4"), { cwd, home });
      const { token, fileName } = splitUrl(issued.relativeUrl);
      expect(yield* resolveAsset(token, fileName)).not.toBeNull();
      useAssistantText("The clip was removed.");
      expect(yield* resolveAsset(token, fileName)).toBeNull();
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("answers real Range and HEAD requests on the asset route without a session", () =>
    Effect.gen(function* () {
      const { home, cwd } = yield* setUp();
      const issued = yield* issueAs(inlineVideo("qa/closecall.mp4"), { cwd, home });
      const context = yield* Effect.context<never>();
      const services = yield* Layer.build(
        HttpRouter.serve(layerAssetRoute, { disableListenLog: true, disableLogger: true }).pipe(
          Layer.provideMerge(NodeHttpServer.layerTest),
          Layer.provide(Layer.succeedContext(context)),
          // The route also serves source-control media; a video link never reaches those services.
          Layer.provide(
            Layer.succeed(BuiltInDrivers.SourceControlDrivers, BuiltInDrivers.fromInstances([])),
          ),
          Layer.provide(Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({})),
        ),
      );
      const client = Context.get(services, HttpClient.HttpClient);
      // No cookie and no Authorization header: the signed path is the whole credential.
      const seek = yield* client.execute(
        HttpClientRequest.get(issued.relativeUrl, { headers: { range: "bytes=500-599" } }),
      );
      expect(seek.status).toBe(206);
      expect(seek.headers["content-range"]).toBe("bytes 500-599/1000");
      expect(seek.headers["accept-ranges"]).toBe("bytes");
      expect(seek.headers["content-type"]).toBe("video/mp4");
      expect(Array.from(new Uint8Array(yield* seek.arrayBuffer))).toEqual(
        Array.from(clipBytes.slice(500, 600)),
      );

      const head = yield* client.execute(HttpClientRequest.head(issued.relativeUrl));
      expect(head.status).toBe(200);
      expect(head.headers["content-length"]).toBe("1000");

      const pastEnd = yield* client.execute(
        HttpClientRequest.get(issued.relativeUrl, { headers: { range: "bytes=5000-" } }),
      );
      expect(pastEnd.status).toBe(416);

      const [prefix, token, fileName] = [
        ASSET_ROUTE_PREFIX,
        ...issued.relativeUrl.slice(`${ASSET_ROUTE_PREFIX}/`.length).split("/"),
      ];
      for (const wrong of [
        `${prefix}/${token}x/${fileName}`,
        `${prefix}/${token}/other.mp4`,
        `${prefix}/not-a-token/${fileName}`,
      ]) {
        const response = yield* client.execute(
          HttpClientRequest.get(wrong, { headers: { range: "bytes=0-9" } }),
        );
        expect(response.status, wrong).toBe(404);
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("serves a video attachment inline with byte ranges", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.makeDirectory(config.attachmentsDir, { recursive: true });
      const attachmentId = "thread-1-00000000-0000-4000-8000-000000000095-mp4";
      const attachmentPath = path.join(config.attachmentsDir, `${attachmentId}.mp4`);
      yield* fs.writeFile(attachmentPath, clipBytes);

      const issued = yield* issueAssetUrl({
        resource: {
          _tag: "attachment",
          attachmentId,
          fileName: "clip.mp4",
          mimeType: "video/mp4",
          disposition: "inline",
        },
      });
      const { token, fileName } = splitUrl(issued.relativeUrl);
      const asset = yield* resolveAsset(token, fileName);
      expect(asset).toMatchObject({ kind: "file", path: attachmentPath, mimeType: "video/mp4" });
      if (asset?.kind !== "file") throw new Error("Expected a video attachment");
      expect("download" in asset ? asset.download : undefined).not.toBe(true);
      const response = HttpServerResponse.toWeb(yield* assetFileResponse(asset, "bytes=100-199"));
      expect(response.status).toBe(206);
      expect(response.headers.get("content-range")).toBe("bytes 100-199/1000");
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(
        Array.from(new Uint8Array(yield* Effect.promise(() => response.arrayBuffer()))),
      ).toEqual(Array.from(clipBytes.slice(100, 200)));
    }).pipe(Effect.provide(layerTest)),
  );
});
