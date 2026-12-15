// hbots: a run cut because its provider server died continues itself, but only a bounded number
// of times and never after a stop.
import { describe, it } from "@effect/vitest";
import { PROVIDER_SERVER_LOST_REASON } from "@t3tools/shared/orchestrationV2Timeline";

import { Provider, Story, Thread } from "../../orchestration-v2/story/Story.ts";

describe("Spec: Run lost to its provider server", () => {
  const story = Story.make({
    name: "provider-server-lost",
    continueThreadsAfterServerUpdate: true,
  });
  const lost = { reason: PROVIDER_SERVER_LOST_REASON };

  it.effect("continues an interrupted run that lost its provider server, once", () => {
    const thread = Thread.ref("server-lost");
    return story(
      Story.runningTurn(thread, "refactor parser"),
      Story.emit(Provider.turnInterrupted(thread, lost)),
      Story.turnStarts(thread, /Continue where you left off/),
      Story.runs(thread, ["interrupted", "running"]),
      Story.emit(Provider.turnCompleted(thread)),
      Story.runs(thread, ["interrupted", "completed"]),
    );
  });

  it.effect("does not continue a lost-server run the user had asked to stop", () => {
    const thread = Thread.ref("server-lost-after-stop");
    return story(
      Story.runningTurn(thread, "stop me"),
      Story.when(Thread.stop(thread)),
      Story.call(Provider.interruptTurn, { threadId: thread }),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(thread, lost)),
      Story.runs(thread, ["interrupted"]),
    );
  });

  it.effect.each(["Stopped by the provider", "Stopped by user"])(
    "does not continue an interrupted run the provider or the user stopped (%s)",
    (reason) => {
      const thread = Thread.ref("server-not-lost");
      return story(
        Story.runningTurn(thread, "refactor parser"),
        Story.emit(Provider.turnInterrupted(thread, { reason })),
        Story.runs(thread, ["interrupted"]),
      );
    },
  );

  it.effect(
    "stops continuing a run lost to its server for the fourth time inside five minutes",
    () => {
      const thread = Thread.ref("server-lost-loop");
      return story(
        Story.runningTurn(thread, "crash the server"),
        Story.emit(Provider.turnInterrupted(thread, lost)),
        Story.turnStarts(thread, /Continue where you left off/),
        Story.emit(Provider.turnInterrupted(thread, lost)),
        Story.turnStarts(thread, /Continue where you left off/),
        Story.emit(Provider.turnInterrupted(thread, lost)),
        Story.turnStarts(thread, /Continue where you left off/),
        Story.runs(thread, ["interrupted", "interrupted", "interrupted", "running"]),
        // The fourth loss inside five minutes ends the chain: nothing starts after it.
        Story.emit(Provider.turnInterrupted(thread, lost)),
        Story.runs(thread, ["interrupted", "interrupted", "interrupted", "interrupted"]),
      );
    },
  );
});
