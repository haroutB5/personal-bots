import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../processRunner.ts";
import { resolveServerEnvironmentLabel } from "./ServerEnvironmentLabel.ts";

const neverExits = ChildProcessSpawner.make(() =>
  Effect.succeed(
    ChildProcessSpawner.makeHandle({
      pid: ChildProcessSpawner.ProcessId(1),
      exitCode: Effect.never,
      exitStatus: Effect.never,
      isRunning: Effect.succeed(true),
      kill: () => Effect.void,
      unref: Effect.succeed(Effect.void),
      stdin: Sink.drain,
      stdout: Stream.never,
      stderr: Stream.never,
      all: Stream.empty,
      getInputFd: () => Sink.drain,
      getOutputFd: () => Stream.empty,
    }),
  ),
);

it.effect("falls back to the hostname when hostnamectl never answers", () =>
  Effect.gen(function* () {
    // Without /etc/machine-info the label comes from hostnamectl, which waits on D-Bus.
    const label = yield* resolveServerEnvironmentLabel({ cwdBaseName: "project" }).pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Hostname, "devbox"),
      Effect.provide(
        Layer.mergeAll(
          FileSystem.layerNoop({ exists: () => Effect.succeed(false) }),
          ProcessRunner.layer.pipe(
            Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, neverExits)),
          ),
        ),
      ),
      Effect.forkChild,
    );
    yield* TestClock.adjust("5 seconds");
    assert.equal(yield* Fiber.join(label), "devbox");
  }),
);

it.effect("decodes systemd escapes in a double-quoted PRETTY_HOSTNAME", () =>
  Effect.gen(function* () {
    const label = yield* resolveServerEnvironmentLabel({ cwdBaseName: "project" }).pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Hostname, "devbox"),
      Effect.provide(
        Layer.mergeAll(
          FileSystem.layerNoop({
            exists: () => Effect.succeed(true),
            readFileString: () =>
              Effect.succeed('PRETTY_HOSTNAME="Bob\\"s \\\\ \\`box\\` \\$HOME"\n'),
          }),
          ProcessRunner.layer.pipe(
            Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, neverExits)),
          ),
        ),
      ),
    );
    assert.equal(label, 'Bob"s \\ `box` $HOME');
  }),
);

// hbots: an explicit label names the environment in pairing and T3 Connect lists, so it wins over every probe.
it.effect("prefers T3CODE_ENVIRONMENT_LABEL over every machine-name probe", () =>
  Effect.gen(function* () {
    const resolveWith = (env: Record<string, string>, machineInfo: string | undefined) =>
      resolveServerEnvironmentLabel({ cwdBaseName: "project" }).pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.Hostname, "devbox"),
        Effect.provide(
          Layer.mergeAll(
            FileSystem.layerNoop({
              exists: () => Effect.succeed(machineInfo !== undefined),
              readFileString: () => Effect.succeed(machineInfo ?? ""),
            }),
            ProcessRunner.layer.pipe(
              Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, neverExits)),
            ),
            ConfigProvider.layer(ConfigProvider.fromEnv({ env })),
          ),
        ),
      );

    // The label short-circuits the probes: neither machine-info nor hostnamectl is consulted.
    assert.equal(
      yield* resolveWith(
        { T3CODE_ENVIRONMENT_LABEL: "  Bots  " },
        'PRETTY_HOSTNAME="Build Agent 01"\n',
      ),
      "Bots",
    );
    // A blank label is ignored and the probes decide.
    assert.equal(
      yield* resolveWith({ T3CODE_ENVIRONMENT_LABEL: "   " }, 'PRETTY_HOSTNAME="Build Agent 01"\n'),
      "Build Agent 01",
    );
  }),
);
