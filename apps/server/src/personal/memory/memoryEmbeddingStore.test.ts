import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";

import { MemoryEmbedder } from "./MemoryEmbedder.ts";
import { makeMemoryEmbeddingStore } from "./memoryEmbeddingStore.ts";

describe("Vector cache load", () => {
  it.live("an interrupted first load does not hang the next one", () =>
    Effect.gen(function* () {
      let calls = 0;
      const sql = (() => (calls++ === 0 ? Effect.never : Effect.succeed([]))) as never;
      const store = yield* makeMemoryEmbeddingStore(sql).pipe(
        Effect.provideService(MemoryEmbedder, { modelId: "m", dims: 2 } as never),
      );
      const first = yield* Effect.forkChild(store.ensureLoaded(), { startImmediately: true });
      yield* Fiber.interrupt(first);
      const second = yield* store.ensureLoaded().pipe(Effect.timeoutOption("2 seconds"));
      expect(Option.isSome(second)).toBe(true);
    }),
  );
});
