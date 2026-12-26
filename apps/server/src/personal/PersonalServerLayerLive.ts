/**
 * The personal server group as one layer: the runtime services and the five
 * personal reactors that start with them.
 *
 * @module personal/PersonalServerLayerLive
 */
import * as Layer from "effect/Layer";

import * as PersonalTurnMemory from "./memory/PersonalTurnMemory.ts";
import { PersonalRuntimeLayerLive } from "./PersonalLayerLive.ts";
import { PersonalBrowserArchiveReactorLive } from "./reactors/PersonalBrowserArchiveReactor.ts";
import { PersonalBrowserTurnReactorLive } from "./reactors/PersonalBrowserTurnReactor.ts";
import { PersonalDeviceAutoCloseReactorLive } from "./reactors/PersonalDeviceAutoCloseReactor.ts";
import { PersonalTaskEndReactorLive } from "./reactors/PersonalTaskEndReactor.ts";
import { PersonalThreadDeletionReactorLive } from "./reactors/PersonalThreadDeletionReactor.ts";

export const PersonalServerLayerLive = Layer.mergeAll(
  PersonalBrowserTurnReactorLive,
  PersonalBrowserArchiveReactorLive,
  PersonalTaskEndReactorLive,
  PersonalThreadDeletionReactorLive,
  PersonalDeviceAutoCloseReactorLive,
  // Turns get their memory block from the service built in this group.
  PersonalTurnMemory.layerConnect,
).pipe(Layer.provideMerge(PersonalRuntimeLayerLive));

/**
 * Puts the personal group on the server stack with the turn context beneath it:
 * a `provideMerge` feeds only what is above it, and session prewarm, inside the
 * group, reads the turn context.
 */
export const providePersonalGroup =
  <TurnOut, TurnError, TurnIn, Out, Error, In>(
    turnContext: Layer.Layer<TurnOut, TurnError, TurnIn>,
    group: Layer.Layer<Out, Error, In>,
  ) =>
  <BaseOut, BaseError, BaseIn>(base: Layer.Layer<BaseOut, BaseError, BaseIn>) =>
    base.pipe(Layer.provideMerge(group), Layer.provideMerge(turnContext));
