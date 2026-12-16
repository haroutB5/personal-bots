import { describe, expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";

import {
  launchFields,
  rememberThreadInstructions,
  withThreadInstructions,
} from "./threadInstructions.ts";

type Runtime = ProviderAdapter.ProviderAdapterSessionRuntime;
type TurnInput = ProviderAdapter.ProviderAdapterTurnInput;

const A = ThreadId.make("thread-a");
const B = ThreadId.make("thread-b");
const C = ThreadId.make("thread-c");

const fakeRuntime = (withCompact: boolean) => {
  const started: Array<[ThreadId, string | undefined]> = [];
  const compacted: Array<[ThreadId, string | undefined]> = [];
  const runtime = {
    driver: "opencode",
    startTurn: (input: TurnInput) =>
      Effect.sync(() => {
        started.push([input.threadId, input.systemInstructions]);
      }),
    ...(withCompact
      ? {
          compactThread: (input: TurnInput) =>
            Effect.sync(() => {
              compacted.push([input.threadId, input.systemInstructions]);
            }),
        }
      : {}),
  } as unknown as Runtime;
  return { runtime, started, compacted };
};

const turn = (threadId: ThreadId, systemInstructions?: string) =>
  ({
    threadId,
    ...(systemInstructions === undefined ? {} : { systemInstructions }),
  }) as unknown as TurnInput;

describe("threadInstructions", () => {
  it.effect("a shared runtime answers each thread with its own persona", () =>
    Effect.gen(function* () {
      const { runtime, started, compacted } = fakeRuntime(true);
      const exposed = withThreadInstructions(runtime);
      rememberThreadInstructions(runtime, { threadId: A, systemInstructions: "PERSONA A" });
      rememberThreadInstructions(runtime, { threadId: B, systemInstructions: "PERSONA B" });
      // An open without instructions keeps what the thread had.
      rememberThreadInstructions(runtime, { threadId: A });
      yield* exposed.startTurn(turn(A));
      yield* exposed.startTurn(turn(B));
      yield* exposed.startTurn(turn(C));
      yield* exposed.startTurn(turn(B, "EXPLICIT"));
      yield* exposed.compactThread!(turn(A));
      expect(started).toEqual([
        [A, "PERSONA A"],
        [B, "PERSONA B"],
        [C, undefined],
        [B, "EXPLICIT"],
      ]);
      expect(compacted).toEqual([[A, "PERSONA A"]]);
      expect(exposed.driver).toBe("opencode");
    }),
  );

  it.effect("keeps personas per runtime and adds no compaction a runtime lacks", () =>
    Effect.gen(function* () {
      const first = fakeRuntime(false);
      const second = fakeRuntime(false);
      rememberThreadInstructions(first.runtime, { threadId: A, systemInstructions: "FIRST" });
      const exposed = withThreadInstructions(second.runtime);
      expect(exposed.compactThread).toBeUndefined();
      yield* exposed.startTurn(turn(A));
      expect(second.started).toEqual([[A, undefined]]);
    }),
  );

  it.effect("a decorated copy reads the personas remembered for the raw runtime", () =>
    Effect.gen(function* () {
      const { runtime, started } = fakeRuntime(false);
      const decorated = { ...runtime } as Runtime;
      rememberThreadInstructions(runtime, { threadId: A, systemInstructions: "RAW" });
      yield* withThreadInstructions(decorated, runtime).startTurn(turn(A));
      expect(started).toEqual([[A, "RAW"]]);
    }),
  );

  it("launchFields leaves absent fields out", () => {
    expect(launchFields({})).toEqual({});
    expect(launchFields({ systemInstructions: undefined, personal: undefined })).toEqual({});
    const personal = { personalBot: true, personalTaskChat: false };
    expect(launchFields({ systemInstructions: "P", personal })).toEqual({
      systemInstructions: "P",
      personal,
    });
  });
});
