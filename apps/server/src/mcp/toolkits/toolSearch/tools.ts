import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolExposure from "../../McpToolExposure.ts";
import { toolSearchHint } from "../../personalToolVisibility.ts";

/**
 * Generated from the tools a personal bot can list (personalToolVisibility.ts),
 * so it never names a tool the caller cannot reach. A family a bot lacks (its
 * device or browser tools are off, it is not a lead or in a group) simply
 * finds nothing. Desktop T3 threads still find their own tools by exact name.
 */
export const TOOL_SEARCH_DESCRIPTION = `Load tools you do not have yet, then call them by name (or via tool_call if your client does not refresh tool lists). Search by name or purpose: ${toolSearchHint()}. Exact names work too.`;

const ToolSearchTool = Tool.make(McpToolExposure.TOOL_SEARCH, {
  description: TOOL_SEARCH_DESCRIPTION,
  parameters: Schema.Struct({ query: Schema.String.check(Schema.isMaxLength(500)) }),
  success: Schema.Struct({
    tools: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        description: Schema.String,
        inputSchema: Schema.optional(Schema.Unknown),
      }),
    ),
    notice: Schema.optional(Schema.String),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [McpInvocationContext.McpInvocationContext, McpToolExposure.McpToolExposure],
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

// hbots hold G5a-tool-call: upstream registers tool_call by hand in McpHttpServer.ts and passes the
// target's raw result (images included) through; hbots keeps its own toolkit tool, which wraps the
// result and refuses targets a bot cannot list, lacks the capability for, or the read-only mode bars.
const ToolCallTool = Tool.make(McpToolExposure.TOOL_CALL, {
  description:
    "Call any tool discovered with tool_search by name and JSON arguments. Use this fallback when your client cannot invoke newly discovered tools directly.",
  parameters: Schema.Struct({
    name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
    arguments: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  }),
  success: Schema.Struct({
    tool: Schema.String,
    isError: Schema.Boolean,
    structuredContent: Schema.optional(Schema.Unknown),
    text: Schema.optional(Schema.String),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [McpInvocationContext.McpInvocationContext, McpToolExposure.McpToolExposure],
}).annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const ToolSearchToolkit = Toolkit.make(ToolSearchTool, ToolCallTool);
