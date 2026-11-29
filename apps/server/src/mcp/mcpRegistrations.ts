/**
 * Registration layers that say which toolkits they register, so the tools
 * `McpHttpServer.layer` serves can be read from the layer itself (the
 * 29b9d2fb99 merge dropped computer_* while hand-kept lists still named it).
 */
import type { Tool } from "effect/ai";
import * as Layer from "effect/Layer";

export interface RegisteredToolkit {
  readonly tools: Record<string, Tool.Any>;
}

const toolkitsByLayer = new WeakMap<object, ReadonlyArray<RegisteredToolkit>>();

/** Marks `layer` as registering `toolkits` (empty for a layer that adds no tools). */
export const registers = <L extends object>(
  toolkits: ReadonlyArray<RegisteredToolkit>,
  layer: L,
): L => {
  toolkitsByLayer.set(layer, toolkits);
  return layer;
};

/** `Layer.mergeAll` of marked registration layers; the result registers all of theirs. */
export const mergeRegistrations = <
  Layers extends [Layer.Layer<never, any, any>, ...Array<Layer.Layer<never, any, any>>],
>(
  ...layers: Layers
) =>
  registers(
    layers.flatMap((layer) => {
      const toolkits = toolkitsByLayer.get(layer);
      if (toolkits === undefined) {
        throw new Error(
          "mergeRegistrations: every MCP registration layer must say what it registers (wrap it in registers()).",
        );
      }
      return toolkits;
    }),
    Layer.mergeAll(...layers),
  );

/** The toolkits a marked layer registers; an unmarked layer registers none that are known. */
export const toolkitsRegisteredBy = (layer: object): ReadonlyArray<RegisteredToolkit> =>
  toolkitsByLayer.get(layer) ?? [];

/** Every tool name a marked layer registers. */
export const toolNamesRegisteredBy = (layer: object): ReadonlyArray<string> => [
  ...new Set(toolkitsRegisteredBy(layer).flatMap((toolkit) => Object.keys(toolkit.tools))),
];
