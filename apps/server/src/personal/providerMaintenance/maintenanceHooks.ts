/**
 * personal-bots fork: our parts of a provider update, called from
 * providerMaintenanceRunner.ts at a few one-line hook points so upstream's
 * edits there merge without ours in the way.
 *
 * - `rollbackUpdatePlan`: "Go back" to the recorded previous version. It may
 *   install an older version than the manifest recommends, unless the manifest
 *   marks it broken, and for mise it first removes the newer installs.
 * - `logMiseInstalledVersions`: records what a mise update left installed.
 * - `detachedUpdate`: runs the update in a daemon fiber.
 */
import type { ProviderInstanceId, ServerProvider } from "@t3tools/contracts";
import type {
  ProviderMaintenanceCapabilities,
  ProviderMaintenanceCommandAction,
} from "@t3tools/provider-core/server/maintenanceResolver";
import { makeTargetedProviderUpdateAction } from "@t3tools/provider-core/server/maintenanceResolver";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import { miseVersionsNewerThan } from "../providerUpdates/miseProviderMaintenance.ts";

export interface RollbackUpdatePlan {
  readonly command: ProviderMaintenanceCommandAction | null;
  readonly rejected: boolean;
}

/**
 * Null unless this update is a rollback; the runner then keeps its own
 * command and checks. A rollback goes only to the version the smoke check
 * recorded as previous, and is refused only when the manifest marks that
 * version broken or unsupported (it is older, so never "recommended").
 */
export const rollbackUpdatePlan = Effect.fn("personal.rollbackUpdatePlan")(function* (input: {
  readonly rollback: boolean;
  readonly fresh: ProviderMaintenanceCapabilities;
  readonly instanceId: ProviderInstanceId;
  readonly targetVersion: string | undefined;
  readonly advisory: { readonly status: string } | null | undefined;
  readonly providers: Effect.Effect<ReadonlyArray<ServerProvider>>;
}) {
  if (!input.rollback) return null;
  const { fresh, instanceId, targetVersion, advisory } = input;
  const recordedPreviousVersion = (yield* input.providers).find(
    (candidate) => candidate.instanceId === instanceId,
  )?.smokeCheck?.previousVersion;
  if (targetVersion === undefined || targetVersion !== recordedPreviousVersion) {
    return { command: null, rejected: true } satisfies RollbackUpdatePlan;
  }
  // A release that exits 1 reports no version, so the rollback takes its
  // targets from the install directory, never the binary.
  const uninstallVersions =
    fresh.update?.lockKey === "mise"
      ? miseVersionsNewerThan(fresh.installedVersions ?? [], targetVersion)
      : [];
  if (uninstallVersions.length > 0) {
    yield* Effect.logInfo("mise rollback removes newer versions", {
      instanceId,
      targetVersion,
      versions: uninstallVersions,
    });
  }
  const command = makeTargetedProviderUpdateAction(fresh, targetVersion, { uninstallVersions });
  return {
    command,
    rejected: !command || advisory?.status === "broken" || advisory?.status === "unsupported",
  } satisfies RollbackUpdatePlan;
});

/** What a mise update left installed, before and after, for the update log. */
export const logMiseInstalledVersions = (
  fresh: ProviderMaintenanceCapabilities,
  verified: ProviderMaintenanceCapabilities,
  instanceId: ProviderInstanceId,
  targetVersion: string | null,
) =>
  fresh.update?.lockKey === "mise"
    ? Effect.logInfo("mise update installed versions", {
        instanceId,
        targetVersion,
        before: fresh.installedVersions ?? [],
        after: verified.installedVersions ?? [],
      })
    : Effect.void;

/**
 * The update runs in a daemon fiber so a Settings page that closes mid update
 * cannot cancel it and leave `updateState` running forever. The caller still
 * waits for the result and receives its error.
 */
export const detachedUpdate =
  <T, A, E>(update: (target: T) => Effect.Effect<A, E>) =>
  (target: T): Effect.Effect<A, E> =>
    Effect.forkDetach(update(target)).pipe(
      Effect.flatMap(Fiber.join),
      Effect.withSpan("ProviderMaintenanceRunner.updateProvider.daemon"),
    );
