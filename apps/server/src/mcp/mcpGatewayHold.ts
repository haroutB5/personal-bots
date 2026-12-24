import {
  managedCapabilityDenial,
  type ManagedPolicySummary,
} from "@t3tools/contracts/managedPolicy";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

/**
 * hbots hold mcp-gateway-always-on: upstream dropped the gateway's Labs switch and runs it for
 * everyone. Bots keep reaching their MCP servers directly, so it stays off here. Upstream's own
 * gateway tests provide `false` to cover its code.
 */
export const McpGatewayHeldOff = Context.Reference<boolean>("t3/mcp/McpGatewayHeldOff", {
  defaultValue: () => true,
});

/** Why the MCP gateway may not run here, or undefined when it may. */
export const mcpGatewayDenial = (
  policy: ManagedPolicySummary | undefined,
): Effect.Effect<string | undefined> =>
  Effect.map(McpGatewayHeldOff, (held) =>
    held
      ? "The MCP gateway is off on this server. Agents sign in to their MCP servers themselves."
      : managedCapabilityDenial(policy, "mcpGateway"),
  );
