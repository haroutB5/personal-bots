import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

/**
 * Extra provider accounts (1.67.92): a second Antigravity (Google) account the
 * owner adds from the phone and picks per bot. Each account is its own provider
 * instance with its own profile folder, so it signs in separately. There is no
 * automatic fallback between accounts.
 */
export const PROVIDER_ACCOUNT_NAME_MAX = 40;

/** The drivers that can hold more than one account from the phone. */
export const PROVIDER_ACCOUNT_DRIVERS = ["antigravity"] as const;
export type ProviderAccountDriver = (typeof PROVIDER_ACCOUNT_DRIVERS)[number];

/**
 * An account added from the phone: `<driver>-[<slug>-]<4 letters or digits>`.
 * Only these can be removed (with their folders) from the phone. The first
 * account and any instance made elsewhere (the desktop settings) are left alone.
 */
export function isAddedProviderAccountId(instanceId: string, driver: string): boolean {
  if (!(PROVIDER_ACCOUNT_DRIVERS as ReadonlyArray<string>).includes(driver)) return false;
  if (instanceId.length > 64 || !instanceId.startsWith(`${driver}-`)) return false;
  return /^(?:[a-z0-9]+-)*[a-z0-9]{4}$/.test(instanceId.slice(driver.length + 1));
}

export const PersonalProviderAccountName = TrimmedNonEmptyString.check(
  Schema.isMaxLength(PROVIDER_ACCOUNT_NAME_MAX),
);

export const PersonalProviderAccountAddInput = Schema.Struct({
  driver: Schema.Literals(PROVIDER_ACCOUNT_DRIVERS),
  displayName: PersonalProviderAccountName,
});
export type PersonalProviderAccountAddInput = typeof PersonalProviderAccountAddInput.Type;

export const PersonalProviderAccountAddResult = Schema.Struct({
  instanceId: ProviderInstanceId,
});
export type PersonalProviderAccountAddResult = typeof PersonalProviderAccountAddResult.Type;

export const PersonalProviderAccountRenameInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  displayName: PersonalProviderAccountName,
});
export type PersonalProviderAccountRenameInput = typeof PersonalProviderAccountRenameInput.Type;

export const PersonalProviderAccountRemoveInput = Schema.Struct({
  instanceId: ProviderInstanceId,
});
export type PersonalProviderAccountRemoveInput = typeof PersonalProviderAccountRemoveInput.Type;
