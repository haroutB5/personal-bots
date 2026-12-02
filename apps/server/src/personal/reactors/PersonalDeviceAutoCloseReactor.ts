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
import { PersonalEngine } from "../engine/PersonalEngine.ts";
import { PersonalTaskService } from "../tasks/PersonalTaskService.ts";

/** Statuses a thread reaches when its turn is over; `waiting` is a provider retry inside the turn. */
const TURN_OVER = new Set(["idle", "stopped", "interrupted", "error"]);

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
    yield* Stream.runForEach(engine.events, (event) =>
      event._tag === "StatusChanged" && TURN_OVER.has(event.status)
        ? autoClose.threadEnded(event.threadId, "turn-ended")
        : Effect.void,
    ).pipe(Effect.ignoreCause({ log: true }), Effect.forkScoped);
    yield* Stream.runForEach(tasks.changes, (task) =>
      PERSONAL_TASK_TERMINAL_STATUSES.includes(task.status) && task.threadId !== null
        ? autoClose.threadEnded(task.threadId, "task-ended")
        : Effect.void,
    ).pipe(Effect.ignoreCause({ log: true }), Effect.forkScoped);
    yield* autoClose
      .sweep()
      .pipe(
        Effect.repeat(Schedule.spaced(`${DEVICE_IDLE_SWEEP_MS} millis`)),
        Effect.ignoreCause({ log: true }),
        Effect.forkScoped,
      );
  }),
);
