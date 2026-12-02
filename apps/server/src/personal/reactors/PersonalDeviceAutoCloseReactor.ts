/**
 * Powers off the simulators and emulators the device tools started once nobody needs them
 * (1.67.81, DeviceAutoClose): when the turn or task of the thread whose agent opened one ends, and
 * after 30 minutes with no use. A separate reactor because the device layer must not depend on the
 * personal engine or the task service.
 */
import { PERSONAL_TASK_TERMINAL_STATUSES } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import { LAUNCHER_LAST_USED_FILE } from "../../device/AgentDeviceShim.ts";
import { DEVICE_IDLE_SWEEP_MS, makeDeviceAutoClose } from "../../device/DeviceAutoClose.ts";
import * as DeviceService from "../../device/DeviceService.ts";
import { DeviceUsage } from "../../device/DeviceUsage.ts";
import { PersonalEngine, type PersonalThreadEvent } from "../engine/PersonalEngine.ts";
import { PersonalTaskService } from "../tasks/PersonalTaskService.ts";

/** The thread whose turn this event ends; a failed turn the provider will retry is not over yet. */
export const turnEndedThread = (event: PersonalThreadEvent) =>
  event._tag === "TurnEnded" &&
  (event.outcome._tag !== "Failed" || event.outcome.failure.providerRetry === null)
    ? event.threadId
    : null;

/**
 * Runs a reactor loop for the layer's lifetime: a failure (these streams fail only with defects) or
 * an end restarts it after a pause instead of ending auto-close until the server restarts.
 */
export const keepRunning = <E>(self: Effect.Effect<void, E>, what: string) =>
  self.pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.failCause(cause)
        : Effect.logWarning(`Device auto-close ${what} stopped; restarting`, { cause }),
    ),
    Effect.andThen(Effect.sleep("5 seconds")),
    Effect.forever,
    Effect.ignoreCause({ log: false }),
    Effect.forkScoped,
  );

export const PersonalDeviceAutoCloseReactorLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const engine = yield* PersonalEngine;
    const tasks = yield* PersonalTaskService;
    const devices = yield* DeviceService.DeviceService;
    const usage = yield* DeviceUsage;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const autoClose = makeDeviceAutoClose({
      devices,
      usage,
      launcherLastUsed: (launcher) =>
        fs.stat(path.join(path.dirname(launcher), LAUNCHER_LAST_USED_FILE)).pipe(
          Effect.map((info) => Option.getOrNull(Option.map(info.mtime, (date) => date.getTime()))),
          Effect.orElseSucceed(() => null),
        ),
    });
    yield* keepRunning(
      Stream.runForEach(engine.events, (event) => {
        const threadId = turnEndedThread(event);
        return threadId === null
          ? Effect.void
          : Clock.currentTimeMillis.pipe(
              Effect.flatMap((endedAt) => autoClose.threadEnded(threadId, "turn-ended", endedAt)),
            );
      }),
      "turn watch",
    );
    yield* keepRunning(
      Stream.runForEach(tasks.changes, (task) =>
        PERSONAL_TASK_TERMINAL_STATUSES.includes(task.status) && task.threadId !== null
          ? Clock.currentTimeMillis.pipe(
              Effect.flatMap((endedAt) =>
                autoClose.threadEnded(task.threadId!, "task-ended", endedAt),
              ),
            )
          : Effect.void,
      ),
      "task watch",
    );
    yield* keepRunning(
      autoClose
        .sweep()
        .pipe(Effect.repeat(Schedule.spaced(`${DEVICE_IDLE_SWEEP_MS} millis`)), Effect.asVoid),
      "idle sweep",
    );
  }),
);
