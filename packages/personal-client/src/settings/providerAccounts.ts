import {
  PROVIDER_ACCOUNT_DRIVERS,
  PROVIDER_ACCOUNT_NAME_MAX,
  isAddedProviderAccountId,
  type PersonalBot,
  type ServerProvider,
} from "@t3tools/contracts";

import { selectUsageCards } from "../usage/usagePresentation.ts";

/**
 * Settings > a provider > Accounts (1.67.92): more than one Google account for
 * Antigravity. Each account is its own provider instance with its own sign-in,
 * usage and limits; bots pick one by name in the bot form. Nothing switches a bot
 * from one account to another by itself.
 */

const DRIVER_LABELS: Readonly<Record<string, string>> = { antigravity: "Antigravity" };

/** The provider can have more than one account (one instance each). */
export function supportsProviderAccounts(driver: string): boolean {
  return (PROVIDER_ACCOUNT_DRIVERS as ReadonlyArray<string>).includes(driver);
}

/** The first account is the instance named after its driver; it can't be removed. */
export function isFirstProviderAccount(instanceId: string, driver: string): boolean {
  return instanceId === driver;
}

/** Only accounts added from the phone can be removed from it (the server refuses the rest). */
export function isRemovableProviderAccount(instanceId: string, driver: string): boolean {
  return isAddedProviderAccountId(instanceId, driver);
}

export interface ProviderAccountRow {
  readonly instanceId: string;
  readonly label: string;
  readonly first: boolean;
  readonly signedIn: boolean;
  /** "Signed in · name@gmail.com", "Not signed in", "Not installed", "Off". */
  readonly status: string;
  /** "5-hour 12% · week 4%", or null before the first reading. */
  readonly usage: string | null;
}

/** The name an account shows. */
export function providerAccountLabel(snapshot: Pick<ServerProvider, "displayName" | "driver">) {
  return snapshot.displayName ?? DRIVER_LABELS[snapshot.driver] ?? snapshot.driver;
}

/** Every account of the driver: the first one first, then the others by name. */
export function providerAccountRows(
  providers: ReadonlyArray<ServerProvider>,
  driver: string,
  now: number,
): ReadonlyArray<ProviderAccountRow> {
  return providers
    .filter((snapshot) => snapshot.driver === driver)
    .toSorted((left, right) => {
      if (isFirstProviderAccount(left.instanceId, driver)) return -1;
      if (isFirstProviderAccount(right.instanceId, driver)) return 1;
      return providerAccountLabel(left).localeCompare(providerAccountLabel(right));
    })
    .map((snapshot) => {
      const signedIn = snapshot.auth.status === "authenticated";
      const who = snapshot.auth.email ?? snapshot.auth.label;
      const status = !snapshot.installed
        ? "Not installed"
        : signedIn
          ? who === undefined
            ? "Signed in"
            : `Signed in · ${who}`
          : "Not signed in";
      return {
        instanceId: snapshot.instanceId,
        label: providerAccountLabel(snapshot),
        first: isFirstProviderAccount(snapshot.instanceId, driver),
        signedIn,
        status: snapshot.enabled ? status : `${status} · off`,
        usage: signedIn ? usageLine(snapshot, now) : null,
      };
    });
}

function usageLine(snapshot: ServerProvider, now: number): string | null {
  const card = selectUsageCards([{ ...snapshot, enabled: true, installed: true }], now).find(
    (entry) => entry.instanceId === snapshot.instanceId,
  );
  if (card === undefined || card.status !== "ready") return null;
  const parts = [
    card.session === null ? null : `5-hour ${Math.round(card.session.usedPercent)}%`,
    card.weeklies[0] === undefined ? null : `week ${Math.round(card.weeklies[0].usedPercent)}%`,
  ].filter((part): part is string => part !== null);
  return parts.length === 0 ? null : `Used ${parts.join(" · ")}`;
}

/** Why the typed name can't be saved, or null when it can. */
export function providerAccountNameProblem(
  draft: string,
  rows: ReadonlyArray<Pick<ProviderAccountRow, "instanceId" | "label">>,
  ownInstanceId: string | null,
): string | null {
  const name = draft.trim();
  if (name.length === 0) return "Type a name for the account.";
  if (name.length > PROVIDER_ACCOUNT_NAME_MAX) {
    return `Keep the name to ${PROVIDER_ACCOUNT_NAME_MAX} characters.`;
  }
  const wanted = normalise(name);
  const taken = rows.some(
    (row) => row.instanceId !== ownInstanceId && normalise(row.label) === wanted,
  );
  return taken ? `Another account is already called ${name}.` : null;
}

function normalise(name: string): string {
  return name.trim().replace(/\s+/g, " ").toLowerCase();
}

/**
 * The bots that stop the account from being removed: any bot whose own model,
 * fallback or schedule names it (on or off), or that runs on it right now.
 * The server checks the same, and server settings too.
 */
export function botsBlockingAccountRemoval(
  instanceId: string,
  bots: ReadonlyArray<PersonalBot>,
): ReadonlyArray<string> {
  return bots
    .toSorted((left, right) => left.sortOrder - right.sortOrder)
    .filter(
      (bot) =>
        bot.modelSelection.instanceId === instanceId ||
        bot.fallback?.modelSelection.instanceId === instanceId ||
        bot.schedule?.modelSelection.instanceId === instanceId ||
        bot.fallbackActive?.modelSelection.instanceId === instanceId,
    )
    .map((bot) => bot.name);
}

/** "Neon uses Gemini work. Move it to another account first, then remove it." */
export function accountRemovalBlockedText(label: string, users: ReadonlyArray<string>): string {
  const names =
    users.length <= 1 ? (users[0] ?? "") : `${users.slice(0, -1).join(", ")} and ${users.at(-1)}`;
  return `${names} ${users.length === 1 ? "uses" : "use"} ${label}. Move ${users.length === 1 ? "it" : "them"} to another account first, then remove it.`;
}
