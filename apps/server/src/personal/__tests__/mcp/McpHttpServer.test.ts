// hbots: personal tests for apps/server/src/mcp/McpHttpServer.test.ts, moved out of upstream's file (phase 3 step 2).
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { expect, it } from "@effect/vitest";
import { NodeHttpServer } from "@effect/platform-node";
import {
  EnvironmentId,
  OrchestratorMcpFailure,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";
import { HttpBody, HttpClient, HttpRouter } from "effect/http";

import * as ServerSettings from "../../../serverSettings.ts";
import { secretRedactor } from "../../secrets/secretRedaction.ts";
import { advertisedJsonSchema } from "../../../mcp/advertisedJsonSchema.ts";
import { advertisedToolList } from "../../../mcp/advertisedTools.ts";
import * as McpHttpServer from "../../../mcp/McpHttpServer.ts";
import { guardedToolkit } from "../../../mcp/McpSecretGuard.ts";
import * as McpToolAccess from "../../../mcp/McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../../mcp/McpToolAccess.testkit.ts";
import * as McpToolExposure from "../../../mcp/McpToolExposure.ts";
import * as McpInvocationContext from "../../../mcp/McpInvocationContext.ts";
import * as McpSessionRegistry from "../../../mcp/McpSessionRegistry.ts";
import * as OrchestratorMcpService from "../../../mcp/OrchestratorMcpService.ts";
import * as ThreadMetadataMcpService from "../../../mcp/ThreadMetadataMcpService.ts";
import * as HandoffImport from "../../../peer/handoff/HandoffImport.ts";
import * as ThreadHandoff from "../../../peer/handoff/ThreadHandoff.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../../../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../../../peer/PeerLinks.ts";
import * as RemoteDelegation from "../../../peer/RemoteDelegation.ts";
import * as OrchestratorHandlers from "../../../mcp/toolkits/orchestrator/handlers.ts";
import { OrchestratorToolkit } from "../../../mcp/toolkits/orchestrator/tools.ts";
import { ToolSearchToolkit } from "../../../mcp/toolkits/toolSearch/tools.ts";

const environmentId = EnvironmentId.make("environment-mcp-test");
const decodeJsonText = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

it.effect(
  "defers personal-bot tools, scope-filters tool_search with schemas, and dispatches tool_call with guards",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const scopeFor = (
          token: string,
          personalBot: McpInvocationContext.McpPersonalBotScope,
          capabilities: ReadonlyArray<McpInvocationContext.McpCapability> = [
            "bots",
            "personal",
            "preview",
          ],
          client?: McpInvocationContext.McpClientCaller,
        ): McpInvocationContext.McpThreadInvocationScope => ({
          environmentId,
          requestNamespace: token,
          thread: {
            threadId: ThreadId.make(`thread-${token}`),
            providerSessionId: token,
            providerInstanceId: ProviderInstanceId.make("antigravity"),
          },
          client,
          capabilities: new Set(capabilities),
          issuedAt: 1,
          personalBot,
        });
        const scopes = new Map([
          ["memberDeferred", scopeFor("memberDeferred", { isLead: false, isGroup: false })],
          ["memberEager", scopeFor("memberEager", { isLead: false, isGroup: false })],
          ["groupDeferred", scopeFor("groupDeferred", { isLead: false, isGroup: true })],
          ["leadDeferred", scopeFor("leadDeferred", { isLead: true, isGroup: false })],
          [
            "noPreviewNoDevice",
            scopeFor("noPreviewNoDevice", { isLead: false, isGroup: false }, ["bots", "personal"]),
          ],
          [
            "readOnlyClient",
            scopeFor(
              "readOnlyClient",
              { isLead: false, isGroup: false },
              ["bots", "personal", "preview"],
              {
                sessionId: "ro-sess",
                label: "read-only",
                access: "read-only",
              },
            ),
          ],
          [
            "planModeClient",
            scopeFor(
              "planModeClient",
              { isLead: false, isGroup: false },
              ["bots", "personal", "preview"],
              {
                sessionId: "plan-sess",
                label: "plan",
                access: "auto",
                narrowedTo: { runtimeMode: "auto", interactionMode: "plan" },
              },
            ),
          ],
        ]);
        const seenNotes: Array<string> = [];
        const PersonalSampleToolkit = Toolkit.make(
          Tool.make("search_memory", {
            description: "Search saved memory.",
            parameters: Schema.Struct({ query: Schema.String }),
            success: Schema.Struct({ hits: Schema.Array(Schema.String) }),
            failure: OrchestratorMcpFailure,
            failureMode: "return",
          }).annotate(Tool.Readonly, true),
          Tool.make("preview_open", {
            description: "Open a browser preview tab.",
            parameters: Schema.Struct({ url: Schema.String }),
            success: Schema.Struct({ opened: Schema.String }),
            failure: OrchestratorMcpFailure,
            failureMode: "return",
          }),
          Tool.make("device_open", {
            description: "Open a simulator device.",
            success: Schema.Struct({}),
            failure: OrchestratorMcpFailure,
            failureMode: "return",
          }),
          Tool.make("create_routine", {
            description: "Create a scheduled routine.",
            // The optional, nullable field is what the compact advertised schema trims.
            parameters: Schema.Struct({
              prompt: Schema.String,
              note: Schema.optional(Schema.NullOr(Schema.String)),
            }),
            success: Schema.Struct({ saved: Schema.String }),
            failure: OrchestratorMcpFailure,
            failureMode: "return",
          }),
          Tool.make("call_vote", {
            description: "Start a group vote.",
            success: Schema.Struct({}),
            failure: OrchestratorMcpFailure,
            failureMode: "return",
          }),
          Tool.make("cast_vote", {
            description: "Cast a ballot.",
            success: Schema.Struct({}),
            failure: OrchestratorMcpFailure,
            failureMode: "return",
          }),
          Tool.make("update_project", {
            description: "Update a team project.",
            success: Schema.Struct({}),
            failure: OrchestratorMcpFailure,
            failureMode: "return",
          }),
          Tool.make("create_bot", {
            description: "Create a new bot.",
            success: Schema.Struct({}),
            failure: OrchestratorMcpFailure,
            failureMode: "return",
          }),
          Tool.make("t3_thread_list", {
            description: "List desktop threads.",
            success: Schema.Struct({}),
            failure: OrchestratorMcpFailure,
            failureMode: "return",
          }),
        );
        const secretValue = "sk-test-secret-token-9999";
        secretRedactor.set("TEST_TOKEN", secretValue);
        yield* Effect.addFinalizer(() => Effect.sync(() => secretRedactor.remove("TEST_TOKEN")));
        const guardedPersonalRegistration = guardedToolkit(PersonalSampleToolkit).pipe(
          Layer.provide(
            McpToolAccess.HandlersLayer.layer(
              McpToolAccess.toLayer(PersonalSampleToolkit, {
                search_memory: McpToolAccess.reads(({ query }) =>
                  Effect.succeed({ hits: [query] }),
                ),
                preview_open: McpToolAccess.reads(({ url }) => Effect.succeed({ opened: url })),
                device_open: McpToolAccess.reads(() => Effect.succeed({})),
                create_routine: McpToolAccess.reads(({ prompt }) =>
                  Effect.sync(() => {
                    seenNotes.push(prompt);
                    return { saved: prompt };
                  }),
                ),
                call_vote: McpToolAccess.reads(() => Effect.succeed({})),
                cast_vote: McpToolAccess.reads(() => Effect.succeed({})),
                update_project: McpToolAccess.reads(() => Effect.succeed({})),
                create_bot: McpToolAccess.reads(() => Effect.succeed({})),
                t3_thread_list: McpToolAccess.reads(() => Effect.succeed({})),
              }),
            ),
          ),
        );
        const serverLayer = McpHttpServer.layerMcpTransport(
          Layer.mergeAll(guardedPersonalRegistration, McpHttpServer.layerToolSearch),
        ).pipe(
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
          Layer.provide(
            Layer.mock(McpSessionRegistry.McpSessionRegistry)({
              resolve: (token) => Effect.succeed(scopes.get(token)),
            }),
          ),
        );
        yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
          Layer.build,
        );
        const httpClient = yield* HttpClient.HttpClient;
        const session = (token: string, deferred: boolean) =>
          Effect.gen(function* () {
            const headers = {
              accept: "application/json, text/event-stream",
              authorization: `Bearer ${token}`,
              ...(deferred ? { "t3-tool-exposure": "deferred" } : {}),
            };
            const initialize = yield* httpClient.post("/mcp", {
              headers,
              body: HttpBody.text(
                `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
                "application/json",
              ),
            });
            const rpc = (method: string, params: object) =>
              httpClient
                .post("/mcp", {
                  headers: {
                    ...headers,
                    "mcp-session-id": initialize.headers["mcp-session-id"]!,
                    "mcp-protocol-version": "2025-06-18",
                  },
                  body: HttpBody.text(
                    JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }),
                    "application/json",
                  ),
                })
                .pipe(
                  Effect.flatMap((response) => response.text),
                  Effect.map((text): unknown =>
                    text
                      .split("\n")
                      .filter((line) => line.startsWith("data: ") || line.startsWith("{"))
                      .map((line) => JSON.parse(line.replace(/^data: /u, "")) as { id?: number })
                      .find((message) => message.id === 2),
                  ),
                );
            return {
              schemas: rpc("tools/list", {}).pipe(
                Effect.map(
                  (body) =>
                    (
                      body as {
                        result: { tools: ReadonlyArray<{ name: string; inputSchema: unknown }> };
                      }
                    ).result.tools,
                ),
              ),
              listed: rpc("tools/list", {}).pipe(
                Effect.map((body) =>
                  (body as { result: { tools: ReadonlyArray<{ name: string }> } }).result.tools
                    .map((listed) => listed.name)
                    .sort(),
                ),
              ),
              call: (name: string, args: object) =>
                rpc("tools/call", { name, arguments: args }).pipe(
                  Effect.map(
                    (body) =>
                      (
                        body as {
                          result: {
                            content?: ReadonlyArray<{ type: string; text?: string }>;
                            structuredContent?: unknown;
                            isError?: boolean;
                          };
                        }
                      ).result,
                  ),
                ),
            };
          });

        const member = yield* session("memberDeferred", true);
        const eager = yield* session("memberEager", false);
        const group = yield* session("groupDeferred", true);
        const lead = yield* session("leadDeferred", true);

        expect(yield* member.listed).toEqual(["search_memory", "tool_call", "tool_search"]);
        expect(yield* eager.listed).toEqual(["create_routine", "preview_open", "search_memory"]);
        // A guarded personal toolkit advertises the compact schema, as before the 29b9d2fb99 merge.
        const tools: Record<string, Tool.Any> = PersonalSampleToolkit.tools;
        expect(
          JSON.stringify(advertisedJsonSchema(tools["create_routine"]!)) !==
            JSON.stringify(Tool.getJsonSchema(tools["create_routine"]!)),
        ).toBe(true);
        for (const listed of yield* eager.schemas) {
          expect(listed.inputSchema, listed.name).toEqual(
            advertisedJsonSchema(tools[listed.name]!),
          );
        }
        expect(yield* group.listed).toEqual([
          "call_vote",
          "cast_vote",
          "search_memory",
          "tool_call",
          "tool_search",
        ]);
        expect(yield* lead.listed).toEqual([
          "search_memory",
          "tool_call",
          "tool_search",
          "update_project",
        ]);

        // Scope-filtered tool_search hides desktop, lead-only, and group-only tools from member bots.
        expect(
          (yield* member.call("tool_search", { query: "t3_thread_list create_bot call_vote" }))
            .structuredContent,
        ).toEqual({ tools: [] });

        // Searching an eligible deferred tool returns its inputSchema and adds it to tools/list.
        expect(
          (yield* member.call("tool_search", { query: "browser preview" })).structuredContent,
        ).toEqual({
          tools: [
            {
              name: "preview_open",
              description: "Open a browser preview tab.",
              inputSchema: expect.objectContaining({
                type: "object",
                properties: expect.objectContaining({ url: expect.any(Object) }),
              }),
            },
          ],
        });
        expect(yield* member.listed).toEqual([
          "preview_open",
          "search_memory",
          "tool_call",
          "tool_search",
        ]);

        // tool_call dispatches through McpServer.callTool and preserves structuredContent/text/isError.
        const previewCall = yield* member.call("tool_call", {
          name: "preview_open",
          arguments: { url: "https://example.com" },
        });
        expect(previewCall.isError).toBe(false);
        expect(previewCall.structuredContent).toEqual({
          tool: "preview_open",
          isError: false,
          structuredContent: { opened: "https://example.com" },
          text: JSON.stringify({ opened: "https://example.com" }),
        });

        // McpSecretGuard redaction runs on arguments dispatched via tool_call.
        const guardedCall = yield* member.call("tool_call", {
          name: "create_routine",
          arguments: { prompt: `Use key ${secretValue}` },
        });
        expect(guardedCall.isError).toBe(false);
        expect(seenNotes).toEqual(["Use key [secret TEST_TOKEN]"]);

        // Recursive calls to tool_search / tool_call are refused.
        const recursiveSearch = yield* member.call("tool_call", {
          name: "tool_search",
          arguments: { query: "browser" },
        });
        expect(recursiveSearch.isError).toBe(true);
        expect(decodeJsonText(recursiveSearch.content?.[0]?.text ?? "")).toMatchObject({
          code: "invalid_request",
        });

        const recursiveCall = yield* member.call("tool_call", {
          name: "tool_call",
          arguments: { name: "preview_open" },
        });
        expect(recursiveCall.isError).toBe(true);
        expect(decodeJsonText(recursiveCall.content?.[0]?.text ?? "")).toMatchObject({
          code: "invalid_request",
        });

        // Visibility guard blocks hidden desktop, lead-only, and group-only tools via tool_call.
        for (const forbidden of ["t3_thread_list", "create_bot", "call_vote"]) {
          const denied = yield* member.call("tool_call", { name: forbidden, arguments: {} });
          expect(denied.isError).toBe(true);
          expect(decodeJsonText(denied.content?.[0]?.text ?? "")).toMatchObject({
            code: "capability_denied",
          });
        }

        // Missing preview or device capability denies preview_open and device_open via tool_call.
        const noCaps = yield* session("noPreviewNoDevice", true);
        for (const [toolName, args] of [
          ["preview_open", { url: "https://example.com" }],
          ["device_open", {}],
        ] as const) {
          const denied = yield* noCaps.call("tool_call", { name: toolName, arguments: args });
          expect(denied.isError).toBe(true);
          expect(decodeJsonText(denied.content?.[0]?.text ?? "")).toMatchObject({
            code: "capability_denied",
          });
        }

        // Read-only and plan-mode clients cannot invoke non-read-only tools via tool_call,
        // but can still invoke read-only tools.
        for (const token of ["readOnlyClient", "planModeClient"] as const) {
          const restricted = yield* session(token, true);
          const blockedWrite = yield* restricted.call("tool_call", {
            name: "create_routine",
            arguments: { prompt: "daily" },
          });
          expect(blockedWrite.isError).toBe(true);
          expect(decodeJsonText(blockedWrite.content?.[0]?.text ?? "")).toMatchObject({
            code: "capability_denied",
          });
          const allowedRead = yield* restricted.call("tool_call", {
            name: "search_memory",
            arguments: { query: "notes" },
          });
          expect(allowedRead.isError).toBe(false);
        }
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

// Review of 32a41959ab68: listing-only hiding let a bot that is not Claude call
// t3_background_wait directly. It now gets tool_call's error, directly and through tool_call.
it.effect("refuses t3_background_wait to a bot whose session does not list it, when called", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const scopeFor = (
        token: string,
        personalBot: McpInvocationContext.McpPersonalBotScope | undefined,
        capabilities: ReadonlyArray<McpInvocationContext.McpCapability>,
      ): McpInvocationContext.McpThreadInvocationScope => ({
        environmentId,
        requestNamespace: token,
        thread: {
          threadId: ThreadId.make(`thread-${token}`),
          providerSessionId: token,
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(capabilities),
        issuedAt: 1,
        ...(personalBot === undefined ? {} : { personalBot }),
      });
      // The session's capability is what counts: ProviderSessionManager gives
      // "background-wait" to a Claude session only.
      const member = { isLead: false, isGroup: false };
      const scopes = new Map([
        ["codexBot", scopeFor("codexBot", member, ["orchestration", "bots", "personal"])],
        [
          "claudeBot",
          scopeFor("claudeBot", member, ["orchestration", "bots", "personal", "background-wait"]),
        ],
        ["codexThread", scopeFor("codexThread", undefined, ["orchestration"])],
      ]);
      const waited: Array<string> = [];
      const serverLayer = McpHttpServer.layerMcpTransport(
        Layer.mergeAll(
          McpHttpServer.toolkitRegistration(OrchestratorToolkit, OrchestratorHandlers.layer),
          McpHttpServer.layerToolSearch,
        ),
      ).pipe(
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: (threadId) =>
              Effect.succeed(McpToolAccessTestkit.liveThreadShell(threadId)),
            awaitBackgroundTasks: (input) =>
              Effect.sync(() => {
                waited.push(input.threadId);
                return { matched: input.taskIds, unmatched: [] };
              }),
          }),
        ),
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(OrchestratorMcpService.OrchestratorMcpService)({}),
            Layer.mock(ThreadMetadataMcpService.ThreadMetadataMcpService)({}),
            Layer.mock(PeerForwarding.PeerForwarding)({}),
            Layer.mock(PeerLinkRequests.PeerLinkRequests)({}),
            Layer.mock(PeerLinks.PeerLinks)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            // Upstream deleted ThreadHandoff.testkit.ts (#55858); these are its two unused mocks.
            Layer.mock(ThreadHandoff.ThreadHandoff)({}),
            Layer.mock(HandoffImport.HandoffImport)({}),
            Layer.mock(McpSessionRegistry.McpSessionRegistry)({
              resolve: (token) => Effect.succeed(scopes.get(token)),
            }),
          ),
        ),
      );
      yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
      );
      const httpClient = yield* HttpClient.HttpClient;
      const call = (token: string, name: string, args: object) =>
        Effect.gen(function* () {
          const headers = {
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${token}`,
          };
          const initialize = yield* httpClient.post("/mcp", {
            headers,
            body: HttpBody.text(
              `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
              "application/json",
            ),
          });
          const response = yield* httpClient.post("/mcp", {
            headers: {
              ...headers,
              "mcp-session-id": initialize.headers["mcp-session-id"]!,
              "mcp-protocol-version": "2025-06-18",
            },
            body: HttpBody.text(
              JSON.stringify({
                jsonrpc: "2.0",
                id: 2,
                method: "tools/call",
                params: { name, arguments: args },
              }),
              "application/json",
            ),
          });
          const text = yield* response.text;
          const message = text
            .split("\n")
            .filter((line) => line.startsWith("data: ") || line.startsWith("{"))
            .map(
              (line) =>
                JSON.parse(line.replace(/^data: /u, "")) as {
                  id?: number;
                  error?: { message?: string };
                  result?: {
                    isError?: boolean;
                    content?: ReadonlyArray<{ text?: string }>;
                    structuredContent?: unknown;
                  };
                },
            )
            .find((entry) => entry.id === 2);
          // Upstream's MCP server registers only the tools a session lists, so a direct call
          // to an unlisted tool is a JSON-RPC error before any handler runs.
          if (message?.error !== undefined) {
            return { isError: true, body: { rpcError: message.error.message } };
          }
          const result = message?.result;
          return {
            isError: result?.isError === true,
            body:
              result?.isError === true
                ? decodeJsonText(result.content?.[0]?.text ?? "")
                : result?.structuredContent,
          };
        });
      const args = { taskIds: ["task-1"] };
      expect(yield* call("codexBot", "t3_background_wait", args)).toEqual({
        isError: true,
        body: { rpcError: "Tool 't3_background_wait' not found" },
      });
      expect(
        yield* call("codexBot", "tool_call", { name: "t3_background_wait", arguments: args }),
      ).toEqual({
        isError: true,
        body: expect.objectContaining({
          code: "capability_denied",
          message: "Tool 't3_background_wait' is not available to this bot.",
        }),
      });
      expect(waited).toEqual([]);
      // A bot with the capability (Claude) reaches the wait. Upstream hides the tool from any
      // thread without the capability, so a Codex thread that is no bot gets it no longer.
      expect(yield* call("claudeBot", "t3_background_wait", args)).toEqual({
        isError: false,
        body: { matched: ["task-1"], unmatched: [] },
      });
      expect(yield* call("codexThread", "t3_background_wait", args)).toEqual({
        isError: true,
        body: { rpcError: "Tool 't3_background_wait' not found" },
      });
      expect(waited).toEqual(["thread-claudeBot"]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("McpToolExposure raises MAX_SESSIONS to 1024 and refreshes LRU recency on isListed", () =>
  Effect.gen(function* () {
    expect(McpToolExposure.MAX_SESSIONS).toBe(1024);
    const exposure = McpToolExposure.make(
      () => [{ name: "preview_open", description: "Open browser preview", inputSchema: {} }],
      () => Effect.void,
      () => Effect.die("unused"),
      { maxSessions: 2 },
    );

    yield* exposure.search("sess-1", "preview");
    yield* exposure.search("sess-2", "preview");
    // Touch sess-1 via isListed so sess-2 becomes the oldest.
    expect(exposure.isListed("sess-1", "preview_open")).toBe(true);
    // Loading sess-3 evicts sess-2, not the active sess-1.
    yield* exposure.search("sess-3", "preview");

    expect(exposure.isListed("sess-1", "preview_open")).toBe(true);
    expect(exposure.isListed("sess-2", "preview_open")).toBe(false);
    expect(exposure.isListed("sess-3", "preview_open")).toBe(true);
  }),
);

it("personal-bot deferred tools/list significantly reduces tool count and JSON bytes vs eager", () => {
  const member = { isLead: false, isGroup: false };
  const eagerTools = advertisedToolList().filter((tool) =>
    McpToolExposure.isToolListedForPersonalBot(tool.name, member),
  );
  const searchTools = Object.values(ToolSearchToolkit.tools).map((tool) => ({
    name: tool.name,
    description: Tool.getDescription(tool),
    inputSchema: advertisedJsonSchema(tool),
  }));
  const deferredTools = [...eagerTools, ...searchTools].filter((tool) =>
    McpToolExposure.isPersonalBotDirectTool(tool.name, member),
  );
  const eagerBytes = Buffer.byteLength(JSON.stringify(eagerTools), "utf8");
  const deferredBytes = Buffer.byteLength(JSON.stringify(deferredTools), "utf8");
  if (process.env.HBOTS_PRINT_DEFER_STATS === "1") {
    // oxlint-disable-next-line effecttsgo/global-console -- Opt-in stats printout for a manual run (HBOTS_PRINT_DEFER_STATS), not test output.
    console.log(
      "PERSONAL_BOT_DEFER_STATS",
      JSON.stringify({
        eagerCount: eagerTools.length,
        deferredCount: deferredTools.length,
        eagerBytes,
        deferredBytes,
        bytesSaved: eagerBytes - deferredBytes,
        pctSaved: Number(((1 - deferredBytes / eagerBytes) * 100).toFixed(1)),
      }),
    );
  }

  expect(deferredTools.length).toBe(McpToolExposure.PERSONAL_BOT_DIRECT_TOOLS.size);
  expect(deferredTools.length).toBeLessThan(eagerTools.length / 3);
  // 35.4% with send_to_user listed (472 B); 34.8% before it.
  expect(deferredBytes).toBeLessThan(eagerBytes * 0.355);
});

it("isToolListedForPersonalBot hides T3 desktop IDE tools and inapplicable lead/group tools while keeping personal tools", () => {
  const member = { isLead: false, isGroup: false };
  expect(McpHttpServer.isToolListedForPersonalBot("save_memory", member)).toBe(true);
  expect(McpHttpServer.isToolListedForPersonalBot("delegate_task", member)).toBe(true);
  expect(McpHttpServer.isToolListedForPersonalBot("request_secret", member)).toBe(true);
  expect(McpHttpServer.isToolListedForPersonalBot("preview_open", member)).toBe(true);
  expect(McpHttpServer.isToolListedForPersonalBot("device_open", member)).toBe(false);
  expect(McpHttpServer.isToolListedForPersonalBot("device_open", member, { hasDevice: true })).toBe(
    true,
  );
  expect(McpHttpServer.isToolListedForPersonalBot("html_render", member)).toBe(true);
  // t3_background_wait is Claude only, and a session says so with its capability.
  expect(McpHttpServer.isToolListedForPersonalBot("t3_background_wait", member)).toBe(false);
  expect(
    McpHttpServer.isToolListedForPersonalBot(
      "t3_background_wait",
      member,
      McpToolExposure.personalBotListingOptions(new Set(["bots", "personal"])),
    ),
  ).toBe(false);
  expect(
    McpHttpServer.isToolListedForPersonalBot(
      "t3_background_wait",
      member,
      McpToolExposure.personalBotListingOptions(new Set(["bots", "personal", "background-wait"])),
    ),
  ).toBe(true);
  expect(McpHttpServer.isToolListedForPersonalBot("t3_thread_list", member)).toBe(false);
  expect(McpHttpServer.isToolListedForPersonalBot("t3_project_create", member)).toBe(false);
  expect(McpHttpServer.isToolListedForPersonalBot("schedule_task", member)).toBe(false);
  // Upstream's home-screen widget tools stay desktop-only, even with home_widgets on.
  for (const widgetTool of ["t3_widget_set", "t3_widget_list", "t3_widget_delete"]) {
    expect(McpHttpServer.isToolListedForPersonalBot(widgetTool, member)).toBe(false);
  }
  expect(McpHttpServer.isToolListedForPersonalBot("link_pull_request", member)).toBe(false);
  expect(McpHttpServer.isToolListedForPersonalBot("orchestrator_capabilities", member)).toBe(false);
  expect(McpHttpServer.isToolListedForPersonalBot("create_bot", member)).toBe(false);
  expect(McpHttpServer.isToolListedForPersonalBot("update_bot", member)).toBe(false);
  expect(McpHttpServer.isToolListedForPersonalBot("call_vote", member)).toBe(false);

  const lead = { isLead: true, isGroup: false };
  expect(McpHttpServer.isToolListedForPersonalBot("create_bot", lead)).toBe(true);
  expect(McpHttpServer.isToolListedForPersonalBot("update_bot", lead)).toBe(true);
  expect(McpHttpServer.isToolListedForPersonalBot("call_vote", lead)).toBe(false);

  const groupMember = { isLead: false, isGroup: true };
  // A message sent during a round reaches the next member, never the one speaking.
  expect(McpHttpServer.isToolListedForPersonalBot("send_to_user", member)).toBe(true);
  expect(McpHttpServer.isToolListedForPersonalBot("send_to_user", groupMember)).toBe(false);
  expect(McpHttpServer.isToolListedForPersonalBot("call_vote", groupMember)).toBe(true);
  expect(McpHttpServer.isToolListedForPersonalBot("cast_vote", groupMember)).toBe(true);
});
