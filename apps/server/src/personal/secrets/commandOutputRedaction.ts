/**
 * Masks saved secrets in live command output before any viewer sees it.
 *
 * Wraps upstream's `CommandOutputHub` once, where it is made. Output arrives in chunks, so each
 * live command keeps one carry: a key split across chunks never reaches a viewer, and what is
 * still held is released, masked, when the command finishes.
 *
 * @module personal/secrets/commandOutputRedaction
 */
import * as Effect from "effect/Effect";

import type {
  CommandOutputHubShape,
  CommandOutputTarget,
} from "../../orchestration-v2/CommandOutputHub.ts";
import { secretRedactor, type SecretRedactor, type SecretStream } from "./secretRedaction.ts";

const commandKey = (target: CommandOutputTarget): string =>
  `${target.threadId}\u0000${target.itemId}`;

export const redactCommandOutput = <S extends Pick<CommandOutputHubShape, "append" | "finish">>(
  hub: S,
  redactor: SecretRedactor = secretRedactor,
): S => {
  // One carry per live command, so a key split across chunks never reaches a viewer.
  const streams = new Map<string, SecretStream>();

  const append: CommandOutputHubShape["append"] = ({ chunk, replace, ...target }) =>
    Effect.suspend(() => {
      if (chunk.length === 0) return Effect.void;
      const key = commandKey(target);
      // A replace restates the whole screen, so a key carried from earlier chunks is stale.
      const stream = (replace === true ? undefined : streams.get(key)) ?? redactor.stream();
      const safe = stream.push(chunk);
      if (stream.holding()) streams.set(key, stream);
      else streams.delete(key);
      return safe.length === 0
        ? Effect.void
        : hub.append({ ...target, chunk: safe, ...(replace === true ? { replace } : {}) });
    });

  const finish: CommandOutputHubShape["finish"] = (target) =>
    Effect.suspend(() => {
      const key = commandKey(target);
      const held = streams.get(key)?.flush() ?? "";
      streams.delete(key);
      return (held.length === 0 ? Effect.void : hub.append({ ...target, chunk: held })).pipe(
        Effect.andThen(hub.finish(target)),
      );
    });

  return { ...hub, append, finish };
};
