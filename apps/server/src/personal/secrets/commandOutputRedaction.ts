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

  const append: CommandOutputHubShape["append"] = ({ chunk, replace, snapshot, ...target }) =>
    Effect.suspend(() => {
      // An empty replace clears the screen, so only an empty append says nothing.
      if (chunk.length === 0 && replace !== true) return Effect.void;
      const key = commandKey(target);
      const mask = (stream: SecretStream, text: string) => {
        const safe = stream.push(text);
        if (stream.holding()) streams.set(key, stream);
        else streams.delete(key);
        return safe;
      };
      // A replace restates the whole screen, so a key carried from earlier chunks is stale.
      const stream = (replace === true ? undefined : streams.get(key)) ?? redactor.stream();
      const safe = mask(stream, chunk);
      if (safe.length === 0 && replace !== true) return Effect.void;
      return hub.append({
        ...target,
        chunk: safe,
        ...(replace === true ? { replace } : {}),
        // The hub reads this instead of the chunk when it dropped the command's tail. It is the
        // provider's own text of the whole output, so it is masked like a replace.
        ...(snapshot === undefined ? {} : { snapshot: () => mask(redactor.stream(), snapshot()) }),
      });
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
