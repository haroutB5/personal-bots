/**
 * What a turn asks of memory, for the turn context beneath the orchestration
 * runtime. Memory reads that runtime (the engine, tasks), so it is built above
 * the turn context and cannot be one of its layer dependencies: the personal
 * group hands the running service down instead ({@link layerConnect}). Both
 * ends are the same instance the websocket and MCP paths use, so what a session
 * was sent is tracked once.
 *
 * @module personal/memory/PersonalTurnMemory
 */
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { PersonalMemoryService } from "./PersonalMemoryService.ts";

type Memory = PersonalMemoryService["Service"];

/** A turn recovered while the server starts may come before the group is built. */
const CONNECT_WAIT = "30 seconds";

export class PersonalTurnMemory extends Context.Service<
  PersonalTurnMemory,
  Pick<Memory, "contextForThread" | "confirmPreferencesSent"> & {
    readonly connect: (memory: Memory) => Effect.Effect<void>;
  }
>()("t3/personal/memory/PersonalTurnMemory") {}

/** @public Service construction is part of the canonical Effect module API. */
export const make = Effect.gen(function* () {
  const connected = yield* Deferred.make<Memory>();
  const memory = Deferred.await(connected).pipe(
    Effect.timeoutOrElse({
      duration: CONNECT_WAIT,
      orElse: () =>
        Effect.die(new Error("Personal memory was never connected to the turn context.")),
    }),
  );
  return PersonalTurnMemory.of({
    connect: (service) => Deferred.succeed(connected, service).pipe(Effect.asVoid),
    contextForThread: (input) =>
      Effect.flatMap(memory, (service) => service.contextForThread(input)),
    // Nothing was listed for a turn if memory never answered, so there is nothing to confirm.
    confirmPreferencesSent: (threadId) =>
      Effect.flatMap(Deferred.isDone(connected), (done) =>
        done
          ? Effect.flatMap(memory, (service) => service.confirmPreferencesSent(threadId))
          : Effect.void,
      ),
  });
});

export const layer = Layer.effect(PersonalTurnMemory, make);

/** Hands the running memory service to the turn context. A missing one is a type error. */
export const layerConnect = Layer.effectDiscard(
  Effect.gen(function* () {
    const turnMemory = yield* PersonalTurnMemory;
    yield* turnMemory.connect(yield* PersonalMemoryService);
  }),
);
