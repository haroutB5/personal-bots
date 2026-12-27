import { describe, expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type {
  CommandOutputHubShape,
  CommandOutputTarget,
} from "../../orchestration-v2/CommandOutputHub.ts";
import { redactCommandOutput } from "./commandOutputRedaction.ts";
import { makeSecretRedactor } from "./secretRedaction.ts";

const KEY = "sk-live-CommandOutput0123456789";
const target = { threadId: ThreadId.make("thread-out"), itemId: "item-1" } as CommandOutputTarget;

const recordingHub = () => {
  const calls: Array<string> = [];
  const hub: Pick<CommandOutputHubShape, "append" | "finish"> = {
    append: ({ chunk, replace }) =>
      Effect.sync(() => {
        calls.push(`${replace === true ? "replace" : "append"}:${chunk}`);
      }),
    finish: () =>
      Effect.sync(() => {
        calls.push("finish");
      }),
  };
  return { hub, calls };
};

describe("redactCommandOutput", () => {
  it.effect("masks a key split across chunks and releases a held tail at finish", () =>
    Effect.gen(function* () {
      const redactor = makeSecretRedactor();
      redactor.set("COMMAND_KEY", KEY);
      const { hub, calls } = recordingHub();
      const redacted = redactCommandOutput(hub, redactor);
      yield* redacted.append({ ...target, chunk: `before ${KEY.slice(0, 8)}` });
      yield* redacted.append({ ...target, chunk: KEY.slice(8) });
      yield* redacted.append({ ...target, chunk: "see sk-live-Com" });
      yield* redacted.finish(target);
      const text = calls.join("|");
      expect(text).not.toContain(KEY);
      expect(text).toContain("[secret COMMAND_KEY]");
      expect(calls.at(-2)).toBe("append:sk-live-Com");
      expect(calls.at(-1)).toBe("finish");
    }),
  );

  it.effect("a replace drops a stale carry and stays a replace", () =>
    Effect.gen(function* () {
      const redactor = makeSecretRedactor();
      redactor.set("COMMAND_KEY", KEY);
      const { hub, calls } = recordingHub();
      const redacted = redactCommandOutput(hub, redactor);
      yield* redacted.append({ ...target, chunk: "x sk-live-Com" });
      yield* redacted.append({ ...target, chunk: "fresh screen", replace: true });
      yield* redacted.finish(target);
      expect(calls).toEqual(["append:x ", "replace:fresh screen", "finish"]);
    }),
  );

  it.effect("an empty replace still clears the screen", () =>
    Effect.gen(function* () {
      const redactor = makeSecretRedactor();
      redactor.set("COMMAND_KEY", KEY);
      const { hub, calls } = recordingHub();
      const redacted = redactCommandOutput(hub, redactor);
      yield* redacted.append({ ...target, chunk: "old screen sk-live-Com" });
      yield* redacted.append({ ...target, chunk: "", replace: true });
      yield* redacted.finish(target);
      expect(calls).toEqual(["append:old screen ", "replace:", "finish"]);
    }),
  );

  it.effect("masks the whole output the hub reads after it dropped a command's tail", () =>
    Effect.gen(function* () {
      const redactor = makeSecretRedactor();
      redactor.set("COMMAND_KEY", KEY);
      const calls: Array<string> = [];
      const redacted = redactCommandOutput(
        {
          append: ({ chunk, snapshot }) =>
            Effect.sync(() => {
              calls.push(snapshot?.() ?? chunk);
            }),
          finish: () => Effect.void,
        },
        redactor,
      );
      const output = `key ${KEY} then sk-live-Com`;
      yield* redacted.append({ ...target, chunk: "then sk-live-Com", snapshot: () => output });
      // The key's start that ends the snapshot is held once, not twice.
      yield* redacted.append({ ...target, chunk: "mandOutput0123456789 done" });
      expect(calls).toEqual(["key [secret COMMAND_KEY] then ", "[secret COMMAND_KEY] done"]);
    }),
  );

  it.effect("passes output through unchanged when no secret is known", () =>
    Effect.gen(function* () {
      const { hub, calls } = recordingHub();
      const redacted = redactCommandOutput(hub, makeSecretRedactor());
      yield* redacted.append({ ...target, chunk: "plain output" });
      yield* redacted.append({ ...target, chunk: "" });
      yield* redacted.finish(target);
      expect(calls).toEqual(["append:plain output", "finish"]);
    }),
  );
});
