// 1.60.42 rebuild: the trace sink appends without holding the event loop (QA saw synchronous
// server.trace.ndjson writes of 1 to 9 s stall every request behind them).
// oxlint-disable effecttsgo/node-builtin-import -- the sink writes real files, and the test reads them back.
import * as NodeFS from "node:fs";

import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";

import { makeTraceSink, type TraceRecord, type TraceSinkOptions } from "./observability.ts";

const record = (name: string): TraceRecord =>
  ({
    type: "effect-span",
    name,
    traceId: "t",
    spanId: name,
    sampled: true,
    kind: "internal",
    startTimeUnixNano: "1",
    endTimeUnixNano: "2",
    durationMs: 0,
    attributes: {},
    events: [],
    links: [],
    exit: { _tag: "Success" },
  }) as unknown as TraceRecord;

const names = (path: string) =>
  NodeFS.readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => (JSON.parse(line) as { name: string }).name);

/** The sink with its appends going through `append`, which runs before the real write. */
const sinkWhoseAppends = (
  append: (call: number) => Effect.Effect<void, PlatformError.PlatformError>,
  options: TraceSinkOptions,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const calls = { count: 0 };
    const sink = yield* makeTraceSink(options).pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fileSystem,
        writeFile: (target, data, writeOptions) =>
          target === options.filePath
            ? Effect.suspend(() => append(++calls.count)).pipe(
                Effect.andThen(fileSystem.writeFile(target, data, writeOptions)),
              )
            : fileSystem.writeFile(target, data, writeOptions),
      }),
    );
    return { sink, calls };
  });

describe("the trace sink does not hold the event loop for a slow disk", () => {
  it.live("a threshold flush returns at once while the append is slow, and nothing is lost", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-trace-async-" });
        const file = path.join(dir, "shared.trace.ndjson");
        // The first append waits until the test lets it go: a stalled disk.
        const gate = yield* Deferred.make<void>();
        const { sink, calls } = yield* sinkWhoseAppends(
          (call) => (call === 1 ? Deferred.await(gate) : Effect.void),
          { filePath: file, maxBytes: 4 * 1024 * 1024, maxFiles: 2, batchWindowMs: 60_000 },
        );
        const before = performance.now();
        // 256 records reach the buffer threshold, which submits the write.
        for (let index = 0; index < 300; index += 1) sink.push(record(`r${index}`));
        const blockedMs = performance.now() - before;
        // The loop was free while the disk "stalled": a timer fires, the file is still empty.
        yield* Effect.sleep("30 millis");
        assert.isBelow(blockedMs, 250);
        assert.equal(calls.count, 1);
        assert.equal(NodeFS.existsSync(file) ? NodeFS.statSync(file).size : 0, 0);
        yield* Deferred.succeed(gate, undefined);
        yield* sink.flush;
        const written = names(file);
        assert.equal(written.length, 300);
        // Order is kept across the batches.
        assert.deepEqual(
          written,
          Array.from({ length: 300 }, (_, index) => `r${index}`),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
  );

  it.live("a failed append drops that batch, and the sink carries on", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-trace-async-" });
        const file = path.join(dir, "shared.trace.ndjson");
        const { sink, calls } = yield* sinkWhoseAppends(
          (call) =>
            call === 1
              ? Effect.fail(
                  PlatformError.systemError({
                    _tag: "Busy",
                    module: "FileSystem",
                    method: "writeFile",
                  }),
                )
              : Effect.void,
          { filePath: file, maxBytes: 4 * 1024 * 1024, maxFiles: 2, batchWindowMs: 60_000 },
        );
        sink.push(record("first"));
        yield* sink.flush;
        // No retry backlog: upstream drops the failed batch and writes what comes next.
        sink.push(record("second"));
        yield* sink.close();
        assert.equal(calls.count, 2);
        assert.deepEqual(names(file), ["second"]);
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
  );
});
