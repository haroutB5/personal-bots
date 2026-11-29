import { PersonalTaskId } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as PersonalTaskRepository from "./PersonalTaskRepository.ts";

const layer = PersonalTaskRepository.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

const state = (alerts: number) => ({
  attemptKey: "task-a:1",
  quietSinceMs: 1_700_000_000_000,
  alerts,
  lastAlertAtMs: alerts === 0 ? null : 1_700_001_200_000,
});

it.effect("a task's stuck alerts are saved, replaced, and read back as written", () =>
  Effect.gen(function* () {
    const repository = yield* PersonalTaskRepository.PersonalTaskRepository;
    const task = PersonalTaskId.make("task-a");
    expect(yield* repository.getStuckState(task)).toEqual(Option.none());
    yield* repository.writeStuckState(task, state(1));
    yield* repository.writeStuckState(task, state(2));
    expect(yield* repository.getStuckState(task)).toEqual(Option.some(state(2)));
  }).pipe(Effect.provide(layer)),
);

it.effect("pruning keeps only the running tasks' alerts and leaves other settings alone", () =>
  Effect.gen(function* () {
    const repository = yield* PersonalTaskRepository.PersonalTaskRepository;
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO personal_meta (key, value) VALUES ('task-chat-auto-archive', 'off')`;
    for (const id of ["task-a", "task-b", "task-c"]) {
      yield* repository.writeStuckState(PersonalTaskId.make(id), state(1));
    }
    yield* repository.pruneStuckStates(["task-b"]);
    const kept = yield* Effect.forEach(["task-a", "task-b", "task-c"], (id) =>
      repository.getStuckState(PersonalTaskId.make(id)).pipe(Effect.map(Option.isSome)),
    );
    expect(kept).toEqual([false, true, false]);
    // Nothing running: every task's alerts go.
    yield* repository.pruneStuckStates([]);
    expect(yield* repository.getStuckState(PersonalTaskId.make("task-b"))).toEqual(Option.none());
    const others = yield* sql<{ readonly key: string }>`SELECT key FROM personal_meta`;
    expect(others.map((row) => row.key)).toEqual(["task-chat-auto-archive"]);
  }).pipe(Effect.provide(layer)),
);

it.effect("a saved state it cannot read counts as none, so the task starts a fresh count", () =>
  Effect.gen(function* () {
    const repository = yield* PersonalTaskRepository.PersonalTaskRepository;
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO personal_meta (key, value) VALUES ('task-stuck:task-a', '{"alerts":')`;
    yield* sql`INSERT INTO personal_meta (key, value) VALUES ('task-stuck:task-b', '{"alerts":"2"}')`;
    expect(yield* repository.getStuckState(PersonalTaskId.make("task-a"))).toEqual(Option.none());
    expect(yield* repository.getStuckState(PersonalTaskId.make("task-b"))).toEqual(Option.none());
  }).pipe(Effect.provide(layer)),
);
