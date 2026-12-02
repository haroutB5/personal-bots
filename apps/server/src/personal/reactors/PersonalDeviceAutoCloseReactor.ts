/**
 * Powers off the simulators and emulators the device tools started once nobody needs them
 * (1.67.81, DeviceAutoClose): when the turn or task of the thread whose agent opened one ends, and
 * after 30 minutes with no use. A separate reactor because the device layer must not depend on the
 * personal engine or the task service.
 */
import { PERSONAL_TASK_TERMINAL_STATUSES } from "@t3tools/contracts";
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

/** A reactor stream that fails restarts after a pause rather than ending auto-close for good. */
const keepRunning = <E>(self: Effect.Effect<void, E>, what: string) =>
  self.pipe(
    Effect.tapCause((cause) => Effect.logWarning(`Device auto-close ${what} stopped`, { cause })),
    Effect.retry(Schedule.spaced("5 seconds")),
    Effect.ignoreCause({ log: true }),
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
        return threadId === null ? Effect.void : autoClose.threadEnded(threadId, "turn-ended");
      }),
      "turn watch",
    );
    yield* keepRunning(
      Stream.runForEach(tasks.changes, (task) =>
        PERSONAL_TASK_TERMINAL_STATUSES.includes(task.status) && task.threadId !== null
          ? autoClose.threadEnded(task.threadId, "task-ended")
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
