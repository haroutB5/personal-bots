import {
  AuthProvidersManageScope,
  type EnvironmentId,
  type ProviderConsumeResetCreditInput,
  type ProviderConsumeResetCreditOutcome,
} from "@t3tools/contracts";
import { useState } from "react";

import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { RESET_CREDIT_PAIR_AGAIN_TEXT, resetCreditFailureText } from "./usagePresentation";

const OUTCOME_TEXT: Record<ProviderConsumeResetCreditOutcome, string> = {
  reset: "Reset applied. Your windows have cleared.",
  nothingToReset: "Nothing to reset right now.",
  noCredit: "No reset credit left.",
  alreadyRedeemed: "That credit was already redeemed.",
};

/**
 * Redeems one banked reset for the Bots usage sheet. Upstream's Limits tab moved to its own
 * choice-based hook (not exported), so the sheet keeps the single-input hook it had in 1.67.95.
 */
export function usePersonalResetCredit(
  environmentId: EnvironmentId,
  input: ProviderConsumeResetCreditInput,
) {
  const canManageProviders = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const consume = useAtomCommand(serverEnvironment.consumeResetCredit, { reportFailure: false });
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);

  const redeem = async () => {
    setConfirming(false);
    if (!readEnvironmentScope(environmentId, AuthProvidersManageScope)) {
      setStatus(RESET_CREDIT_PAIR_AGAIN_TEXT);
      return;
    }
    setBusy(true);
    setStatus(null);
    const result = await consume({ environmentId, input });
    setBusy(false);
    if (result._tag === "Success") {
      setStatus(result.value.warning ?? OUTCOME_TEXT[result.value.outcome]);
      return;
    }
    setStatus(resetCreditFailureText(result.cause));
  };

  return { canManageProviders, confirming, setConfirming, busy, status, redeem };
}
