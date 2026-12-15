// personal-bots fork: the usage view's presentations without the bots server's
// providers whose "Show usage" the owner turned off. Kept out of
// UsageLimitsPooled.tsx so upstream's edits there merge without ours in the way.
import type { EnvironmentPresentationWithProviders } from "@t3tools/client-runtime/state/presentation";
import type { EnvironmentId } from "@t3tools/contracts";

import { useHiddenUsageProviders, usePersonalEnvironmentId } from "../usePersonalBots";

export function useShownUsagePresentations(
  presentations: ReadonlyMap<EnvironmentId, EnvironmentPresentationWithProviders>,
): ReadonlyMap<EnvironmentId, EnvironmentPresentationWithProviders> {
  const personalEnvironmentId = usePersonalEnvironmentId();
  const hiddenPersonalInstances = useHiddenUsageProviders(personalEnvironmentId);
  if (!hiddenPersonalInstances?.size) return presentations;
  return new Map(
    [...presentations].map(
      ([id, presentation]): [EnvironmentId, EnvironmentPresentationWithProviders] => {
        const config = presentation.serverConfig;
        if (id !== personalEnvironmentId || config === null) return [id, presentation];
        return [
          id,
          {
            ...presentation,
            serverConfig: {
              ...config,
              providers: config.providers.filter(
                (provider) => !hiddenPersonalInstances.has(provider.instanceId),
              ),
            },
          },
        ];
      },
    ),
  );
}
