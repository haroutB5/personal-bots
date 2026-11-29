import { useState } from "react";
import { Alert } from "react-native";

import {
  findSecrets,
  removeSecrets,
  SECRET_PROMPT_MESSAGE,
  secretPromptTitle,
  type SecretKind,
} from "./secretGuard";

/** What a composer does with a message about to go out. */
export type SecretCheck =
  | { readonly kind: "send" }
  /** The question was dismissed, or is already open: send nothing, keep the draft. */
  | { readonly kind: "hold" }
  /** Take the secret out of the draft, and open the secure form when `secure` says so. */
  | { readonly kind: "remove"; readonly secure: SecretKind | null };

export type SecretChoice = "secure" | "remove" | "send";

/** Android shows three buttons with the last as the main one, on the right. */
export function askAboutSecret(kind: SecretKind): Promise<SecretChoice | null> {
  return new Promise((resolve) => {
    Alert.alert(
      secretPromptTitle(kind),
      SECRET_PROMPT_MESSAGE,
      [
        { text: "Send anyway", style: "destructive", onPress: () => resolve("send") },
        { text: "Remove it", onPress: () => resolve("remove") },
        { text: "Use secure form", onPress: () => resolve("secure") },
      ],
      { cancelable: true, onDismiss: () => resolve(null) },
    );
  });
}

/**
 * Asks before a password or key goes out in a message. "Send anyway" holds for
 * that exact text, so a retry of the same message is not asked about again, and
 * a second tap while the question is open sends nothing.
 */
export function makeSecretCheck(
  ask: (kind: SecretKind) => Promise<SecretChoice | null>,
): (text: string) => Promise<SecretCheck> {
  let approved: string | null = null;
  let asking = false;
  return async (text) => {
    if (asking) return { kind: "hold" };
    if (approved === text) return { kind: "send" };
    const finding = findSecrets(text);
    if (finding === null) return { kind: "send" };
    asking = true;
    try {
      const choice = await ask(finding.kind);
      if (choice === null) return { kind: "hold" };
      if (choice === "send") {
        approved = text;
        return { kind: "send" };
      }
      return { kind: "remove", secure: choice === "secure" ? finding.kind : null };
    } finally {
      asking = false;
    }
  };
}

/** One check per composer, kept across renders. */
export function useSecretCheck(): (text: string) => Promise<SecretCheck> {
  const [check] = useState(() => makeSecretCheck(askAboutSecret));
  return check;
}

/** The draft with what the check found taken out, or the same text when nothing is there. */
export function withoutSecrets(text: string): string {
  const finding = findSecrets(text);
  return finding === null ? text : removeSecrets(text, finding);
}
