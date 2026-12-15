import {
  AuthProvidersManageScope,
  EnvironmentAuthorizationError,
  type PersonalBotTokenUsageResult,
  type ProviderConsumeResetCreditInput,
  type ResetCreditKind,
  type ServerProvider,
  type ServerProviderResetCredits,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { usageResetSinceReading, windowHasReset } from "@t3tools/shared/personalUsageLimits";
import { formatDuration, limitsNotice } from "@t3tools/shared/usageLimitsCopy";

import { formatUsd } from "./formatUsd.ts";
import type { ProviderWithUsageBalance } from "./usageBalanceWire.ts";

const NO_HIDDEN_PROVIDERS: ReadonlySet<string> = new Set();

/** Drivers surfaced as cards, in display order. */
export const USAGE_CARD_DRIVERS = [
  "claudeAgent",
  "codex",
  "opencode",
  "deepseek",
  "antigravity",
] as const;
export type UsageCardDriver = (typeof USAGE_CARD_DRIVERS)[number];

export const USAGE_CARD_TITLES: Record<UsageCardDriver, string> = {
  claudeAgent: "Claude",
  codex: "Codex",
  opencode: "OpenCode",
  deepseek: "DeepSeek",
  antigravity: "Antigravity",
};

function clampPercent(value: number): number {
  return Math.round(Math.max(0, Math.min(100, value)));
}

export interface UsageWindowRow {
  readonly id: string;
  readonly label: string;
  /** Share of quota spent, 0..100 — bars and labels show what is used. */
  readonly usedPercent: number;
  /** Human countdown from `resetsAt`, or null when the window names no reset. */
  readonly resetLabel: string | null;
  /** Local clock time for the reset, with a weekday when it is not today. */
  readonly resetTimeLabel: string | null;
}

export type UsageCardStatus =
  /**
   * Bars to draw: the provider's last known windows, however old (`checkedAt`
   * says how old), even while a probe runs or after one failed. Individual
   * missing rows still read "not reported".
   */
  | "ready"
  /** No windows, and asking again will not help: API-key style account, or signed out. */
  | "unavailable"
  /** Never read: no reading has ever come back for this provider. */
  | "not-reported";

export interface UsageCard {
  readonly driver: UsageCardDriver;
  readonly title: string;
  /** Plan label from provider auth, when the server names one. */
  readonly plan: string | undefined;
  readonly status: UsageCardStatus;
  /** Why there are no bars (unavailable message, signed out, or the probe's reason). */
  readonly notice: string | null;
  /**
   * The newest refresh failed while the bars above are an older reading: the
   * short reason, or "" when the server named none. Null when the last
   * refresh did not fail (or there are no bars).
   */
  readonly refreshFailure: string | null;
  /**
   * A window has reset since the bars were read: the bars already show it
   * empty, and the reading is worth asking for again. Absent means false.
   */
  readonly resetSinceReading?: boolean;
  readonly session: UsageWindowRow | null;
  readonly weeklies: readonly UsageWindowRow[];
  readonly windows?: readonly UsageWindowRow[];
  /** Epoch millis the snapshot was checked, or null when unknown. */
  readonly checkedAt: number | null;
  /**
   * Banked reset credits and where to redeem them: the native instance the
   * bars come from, the same target upstream's Limits tab uses. Null when the
   * card has no bars or the provider reports no credits.
   */
  readonly resetCredits: UsageCardResetCredits | null;
  /**
   * A prepaid balance instead of windows (DeepSeek). Null for every window
   * provider; a card with a balance has no session or weekly rows.
   */
  readonly balance: UsageBalanceView | null;
  /**
   * The provider instance the card reads. Two Antigravity accounts give two
   * cards with the same driver, so lists key cards by this, not the driver.
   */
  readonly instanceId?: string;
}

/** The money half of a card: what is left of a prepaid balance. */
export interface UsageBalanceView {
  readonly currency: string;
  readonly total: number;
  readonly granted: number;
  readonly toppedUp: number;
  /** The provider's own answer to "can this account make API calls". */
  readonly isAvailable: boolean;
  /** Epoch millis the provider returned these numbers, or null when unparseable. */
  readonly fetchedAt: number | null;
  /**
   * The API-price value of our own records of these turns, at the published
   * DeepSeek-V4-Flash rates; null when there are none to price. This is our
   * figure, not the provider's: the balance endpoint stays the check.
   */
  readonly spent: UsageBalanceSpend | null;
}

/** The spend half: what the usage scan says our DeepSeek turns cost. */
export interface UsageBalanceSpend {
  /** USD at the published rates, never converted from the balance's currency. */
  readonly costUsd: number;
  /** Epoch millis of the earliest record the figure covers. */
  readonly sinceMs: number;
}

export interface UsageCardResetCredits {
  readonly credits: ServerProviderResetCredits;
  readonly input: ProviderConsumeResetCreditInput;
}

/**
 * "resets in 2h 13m" from an ISO reset instant. Null when the instant is
 * missing or unparseable; "resets now" once the clock has passed it.
 * (`relativeTime.ts` only formats the past, so the future lives here.)
 */
export function formatResetCountdown(resetsAt: string | undefined, now: number): string | null {
  if (resetsAt === undefined) return null;
  const at = Date.parse(resetsAt);
  if (!Number.isFinite(at)) return null;
  if (at <= now) return "resets now";
  return `resets in ${formatDuration(at - now)}`;
}

/** The sheet's subtitle, naming the cards it shows: "Token windows for Claude and Codex". */
export function usageSheetDescription(cards: readonly UsageCard[]): string {
  const titles = cards.map((card) => card.title);
  const list =
    titles.length <= 1
      ? (titles[0] ?? "")
      : `${titles.slice(0, -1).join(", ")} and ${titles[titles.length - 1]}`;
  const balance = cards.some((card) => card.balance !== null);
  const windows = cards.some((card) => card.balance === null);
  if (list === "") return "No providers to show";
  const kind =
    balance && windows ? "Token windows and balance" : balance ? "Balance" : "Token windows";
  return `${kind} for ${list}`;
}

/**
 * The OpenCode spend line for the week, from the same usage scan the Token
 * usage card reads: the API-price value of the tokens we recorded, never the
 * flat Go subscription's charge. Null until the scan has a figure, so the card
 * shows no invented zero.
 */
export function selectOpenCodeSpendLine(
  result: PersonalBotTokenUsageResult | null | undefined,
): string | null {
  const week = result?.windows.find((usageWindow) => usageWindow.id === "week");
  const row = week?.providers.find((provider) => provider.provider === "opencode");
  if (!row || row.costUsd <= 0) return null;
  const amount = formatUsd(row.costUsd);
  return row.unpricedTokens > 0
    ? `Our 7-day estimate: ${amount}, plus unpriced tokens`
    : `Our 7-day estimate: ${amount}`;
}

/** How each kind of banked reset is named, in the row and in the Redeem button. */
const RESET_KIND_NOUNS: Record<ResetCreditKind, { readonly noun: string; readonly short: string }> =
  {
    fable: { noun: "Fable reset", short: "Fable" },
    full: { noun: "general reset", short: "general" },
    session: { noun: "5-hour reset", short: "5-hour" },
    weekly: { noun: "weekly reset", short: "weekly" },
  };

function resetKindNoun(kind: ResetCreditKind, count: number): string {
  const noun = RESET_KIND_NOUNS[kind].noun;
  return count === 1 ? noun : `${noun}s`;
}

/**
 * "2 Fable resets banked", "1 Fable reset, 1 general reset banked", or the
 * unnamed "2 resets banked" when the source does not say what the credits
 * do (an old server snapshot). The next credit's kind is named first.
 */
export function resetCreditsHeadline(credits: ServerProviderResetCredits): string {
  const groups = credits.kinds ?? [];
  const named =
    groups.length > 0 &&
    groups.reduce((sum, group) => sum + group.availableCount, 0) === credits.availableCount;
  if (!named) {
    return `${credits.availableCount} ${credits.availableCount === 1 ? "reset" : "resets"} banked`;
  }
  const ordered =
    credits.nextKind === undefined
      ? groups
      : [
          ...groups.filter((group) => group.kind === credits.nextKind),
          ...groups.filter((group) => group.kind !== credits.nextKind),
        ];
  return `${ordered
    .map((group) => `${group.availableCount} ${resetKindNoun(group.kind, group.availableCount)}`)
    .join(", ")} banked`;
}

/** "Redeem Fable", "Redeem general", or today's "Redeem" without a named kind. */
export function resetCreditRedeemLabel(credits: ServerProviderResetCredits): string {
  return credits.nextKind === undefined
    ? "Redeem"
    : `Redeem ${RESET_KIND_NOUNS[credits.nextKind].short}`;
}

/**
 * The confirm dialog for the credit Redeem will spend: its title, and a body
 * matching what that kind clears. Without a named kind the text is unchanged
 * from before the kinds existed.
 */
export function resetCreditConfirm(
  credits: ServerProviderResetCredits,
  title: string,
): { readonly title: string; readonly body: string } {
  const kind = credits.nextKind;
  if (kind === undefined) {
    return {
      title: `Redeem a banked ${title} reset?`,
      body: `This uses one of your banked resets and clears the current ${title} limit windows now. It cannot be undone.`,
    };
  }
  const bodies: Record<ResetCreditKind, string> = {
    fable:
      "This uses one banked Fable reset. It clears your 5-hour window and returns what Fable used to your weekly limit. It cannot be undone.",
    full: `This uses one banked general reset and clears all your current ${title} limit windows now. It cannot be undone.`,
    session:
      "This uses one banked 5-hour reset and clears your current 5-hour window now. It cannot be undone.",
    weekly:
      "This uses one banked weekly reset and clears your weekly limit now. It cannot be undone.",
  };
  return {
    title: `Redeem a banked ${title} ${RESET_KIND_NOUNS[kind].noun}?`,
    body: bodies[kind],
  };
}

/** "26d 15h" until the next banked credit expires, or null when none is reported. */
export function resetCreditsExpiresIn(
  credits: ServerProviderResetCredits,
  now: number,
): string | null {
  if (credits.nextExpiresAt === undefined) return null;
  const at = Date.parse(credits.nextExpiresAt);
  return Number.isFinite(at) ? formatDuration(at - now) : null;
}

/** What the card says instead of offering a Redeem this device cannot authorize. */
export const RESET_CREDIT_PAIR_AGAIN_TEXT = "Pair this device again to redeem resets.";

/** A server scope refusal on the redeem call itself; nothing was spent. */
export const RESET_CREDIT_NO_SCOPE_TEXT =
  "This device is not allowed to redeem resets. Pair it again to allow it. No credit was used.";

/** The claim was sent, but its outcome cannot be known from the answer. */
export const RESET_CREDIT_UNKNOWN_OUTCOME_TEXT =
  "The reset outcome is unknown. Refresh usage before trying again.";

/**
 * What a banked-credit card may offer this device. One rule for the phone and
 * both web cards: a redeem needs `providers:manage`, else the pairing line.
 */
export type ResetCreditOffer =
  | { readonly _tag: "Hidden" }
  | { readonly _tag: "Redeem" }
  | { readonly _tag: "PairAgain"; readonly notice: string };

export function resetCreditOffer(
  availableCount: number,
  hasProvidersManageScope: boolean,
): ResetCreditOffer {
  if (availableCount === 0) return { _tag: "Hidden" };
  return hasProvidersManageScope
    ? { _tag: "Redeem" }
    : { _tag: "PairAgain", notice: RESET_CREDIT_PAIR_AGAIN_TEXT };
}

const RESET_CREDIT_REFUSED_TEXT = "Could not use the reset credit. No credit was used.";

/** Server outcomes that may reach the user unchanged. */
const KNOWN_RESET_CREDIT_FAILURES: ReadonlySet<string> = new Set([
  "Claude returned a malformed reset credit.",
  "Claude could not read its login.",
  "Claude could not read its account.",
  "Sign in to Claude again to redeem resets.",
  "Claude is rate limiting resets. Try again soon.",
  "Claude resets are cooling down. Try again later.",
  "The reset was applied, but Claude could not confirm the new limits. Refresh to check.",
  "The reset was applied, but Codex could not confirm the new limits. Refresh to check.",
]);

const isEnvironmentAuthorizationError = Schema.is(EnvironmentAuthorizationError);

/**
 * Only a known server sentence is repeated. A transport error, a defect or an
 * unknown shape cannot say whether a credit was spent, and its text can carry
 * hosts, paths or error codes.
 */
export function resetCreditFailureText(cause: Cause.Cause<unknown>): string {
  const error = Cause.hasInterruptsOnly(cause) ? undefined : Cause.squash(cause);
  if (isEnvironmentAuthorizationError(error)) {
    return error.requiredPermission === AuthProvidersManageScope
      ? RESET_CREDIT_NO_SCOPE_TEXT
      : RESET_CREDIT_REFUSED_TEXT;
  }
  const message = error instanceof Error ? error.message.trim() : "";
  if (KNOWN_RESET_CREDIT_FAILURES.has(message)) return message;
  return RESET_CREDIT_UNKNOWN_OUTCOME_TEXT;
}

/** "Resets 14:30" today, or "Resets Mon 09:00" on another local day. */
export function formatResetTime(resetsAt: string | undefined, now: number): string | null {
  if (resetsAt === undefined) return null;
  const at = Date.parse(resetsAt);
  if (!Number.isFinite(at)) return null;
  // oxlint-disable-next-line effecttsgo/global-date -- Local calendar fields (day, month, year) for display.
  const reset = new Date(at);
  // oxlint-disable-next-line effecttsgo/global-date -- Local calendar fields (day, month, year) for display.
  const today = new Date(now);
  const sameDay =
    reset.getFullYear() === today.getFullYear() &&
    reset.getMonth() === today.getMonth() &&
    reset.getDate() === today.getDate();
  const formatted = new Intl.DateTimeFormat(undefined, {
    ...(sameDay ? {} : { weekday: "short" as const }),
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(reset);
  return `Resets ${formatted}`;
}

function toRow(usageWindow: ServerProviderUsageWindow, now: number): UsageWindowRow {
  // Past its reset the window starts over: show it empty now rather than the
  // spent reading until the next read comes back.
  if (windowHasReset(usageWindow, now)) {
    const time = formatResetTime(usageWindow.resetsAt, now);
    return {
      id: usageWindow.id,
      label: usageWindow.label,
      usedPercent: 0,
      resetLabel: null,
      resetTimeLabel: time === null ? null : time.replace(/^Resets /, "Reset at "),
    };
  }
  return {
    id: usageWindow.id,
    label: usageWindow.label,
    usedPercent: clampPercent(usageWindow.usedPercent),
    resetLabel: formatResetCountdown(usageWindow.resetsAt, now),
    resetTimeLabel: formatResetTime(usageWindow.resetsAt, now),
  };
}

/**
 * Pick the 5-hour session row: the first `session` window, else a window
 * whose id names the five-hour bucket (Claude's `five_hour`).
 */
function pickSession(
  windows: ReadonlyArray<ServerProviderUsageWindow>,
  now: number,
): UsageWindowRow | null {
  const direct = windows.filter((usageWindow) => usageWindow.kind === "session");
  if (direct.length > 0) {
    const ordered = [...direct].sort((a, b) =>
      b.usedPercent !== a.usedPercent
        ? b.usedPercent - a.usedPercent
        : a.id === "gemini-5h"
          ? -1
          : b.id === "gemini-5h"
            ? 1
            : 0,
    );
    return toRow(ordered[0]!, now);
  }
  const fallback = windows.find((usageWindow) =>
    usageWindow.id.toLowerCase().includes("five_hour"),
  );
  return fallback ? toRow(fallback, now) : null;
}

/**
 * All weekly rows in server order, deduped by id: every `weekly` window,
 * else every window whose id names a seven-day bucket (Claude's
 * `seven_day` plus per-model weeklies like `seven_day_fable`).
 */
function pickWeeklies(
  windows: ReadonlyArray<ServerProviderUsageWindow>,
  now: number,
): readonly UsageWindowRow[] {
  const direct = windows.filter((usageWindow) => usageWindow.kind === "weekly");
  const source =
    direct.length > 0
      ? direct
      : windows.filter((usageWindow) => {
          const id = usageWindow.id.toLowerCase();
          return id.includes("seven_day") || id.includes("week");
        });
  const seen = new Set<string>();
  const rows: UsageWindowRow[] = [];
  for (const usageWindow of source) {
    if (seen.has(usageWindow.id)) continue;
    seen.add(usageWindow.id);
    rows.push(toRow(usageWindow, now));
  }
  return rows;
}

function parseCheckedAt(value: string | undefined): number | null {
  if (value === undefined) return null;
  const at = Date.parse(value);
  return Number.isFinite(at) ? at : null;
}

/** Newest usable snapshot wins when several instances share a driver. */
function newestInstance(
  providers: ReadonlyArray<ServerProvider>,
  driver: UsageCardDriver,
  hidden: ReadonlySet<string>,
): ServerProvider | null {
  let best: ServerProvider | null = null;
  let bestAt = Number.NEGATIVE_INFINITY;
  for (const provider of providers) {
    if (provider.driver !== driver || !provider.enabled || !provider.installed) continue;
    if (hidden.has(provider.instanceId)) continue;
    const at = parseCheckedAt(provider.usageLimits?.checkedAt) ?? Number.NEGATIVE_INFINITY;
    if (best === null || at > bestAt) {
      best = provider;
      bestAt = at;
    }
  }
  return best;
}

/** First sentence of a provider message, for a one-line reason. */
function firstSentence(message: string | undefined): string | null {
  const text = message?.replace(/\s+/g, " ").trim();
  if (!text) return null;
  const sentence = /^(.+?[.!?])(?:\s|$)/.exec(text)?.[1] ?? text;
  return sentence.replace(/[.!?]+$/, "") || null;
}

/**
 * Why a provider that has never been read shows no bars, said plainly: signed
 * out, the API-key kind of account, the probe's own failure, else null (a
 * probe has simply not come back yet).
 */
function placeholderNotice(provider: ServerProvider, title: string): string | null {
  const limits = provider.usageLimits;
  if (limits?.unavailable?.reason === "unsupported") {
    return limits.unavailable.message ?? "This account has no subscription limits.";
  }
  if (provider.auth.status === "unauthenticated") {
    return `Not signed in to ${title}. Sign in on this computer to see usage.`;
  }
  if (limits?.unavailable?.reason === "probeFailed") {
    return (
      limits.unavailable.message ?? firstSentence(provider.message) ?? "Could not read limits."
    );
  }
  if (provider.status === "error") {
    return firstSentence(provider.message) ?? `${title} could not be checked.`;
  }
  if (limits !== undefined && limits.windows.length === 0) return limitsNotice(limits);
  return null;
}

/**
 * One card per driver (Claude, Codex, DeepSeek) from the providers the config
 * stream already publishes. Drivers with no configured instance get no card.
 * A provider with windows always shows them: the server keeps the last good
 */
export function selectUsageCards(
  providers: ReadonlyArray<ServerProvider>,
  now: number,
  /** Instances the owner turned "Show usage" off for in Settings > Providers. */
  hidden: ReadonlySet<string> = NO_HIDDEN_PROVIDERS,
): readonly UsageCard[] {
  const cards: UsageCard[] = [];
  for (const driver of USAGE_CARD_DRIVERS) {
    // Antigravity can have several Google accounts, each with its own limits: one card each.
    // Other drivers keep one card, from the newest reading.
    const instances =
      driver === "antigravity"
        ? accountInstances(providers, driver, hidden)
        : [newestInstance(providers, driver, hidden)].filter(
            (provider): provider is ServerProvider => provider !== null,
          );
    for (const provider of instances) {
      const title =
        instances.length > 1
          ? (provider.displayName ?? USAGE_CARD_TITLES[driver])
          : USAGE_CARD_TITLES[driver];
      if (driver === "deepseek") {
        cards.push(deepSeekCard(provider, title));
        continue;
      }
      const limits = provider.usageLimits;
      if (limits && limits.unavailable?.reason !== "unsupported" && limits.windows.length > 0) {
        const failure =
          limits.refreshFailed !== undefined
            ? (limits.refreshFailed.message ?? "")
            : limits.unavailable?.reason === "probeFailed"
              ? (limits.unavailable.message ?? "")
              : null;
        const isAntigravity = driver === "antigravity";
        const isThirdPartyAntigravity = (w: ServerProviderUsageWindow): boolean => {
          const id = w.id.toLowerCase();
          const label = w.label.toLowerCase();
          return (
            id.startsWith("3p-") ||
            id.includes("claude") ||
            id.includes("gpt") ||
            label.includes("claude") ||
            label.includes("gpt")
          );
        };
        const stripWindows = isAntigravity
          ? limits.windows.filter((w) => !isThirdPartyAntigravity(w))
          : limits.windows;
        const weeklies = pickWeeklies(stripWindows, now);
        const orderedWeeklies = isAntigravity
          ? [...weeklies].sort((a, b) =>
              b.usedPercent !== a.usedPercent
                ? b.usedPercent - a.usedPercent
                : a.id === "gemini-weekly"
                  ? -1
                  : b.id === "gemini-weekly"
                    ? 1
                    : 0,
            )
          : weeklies;

        cards.push({
          driver,
          title,
          plan: provider.auth.label,
          status: "ready",
          notice: null,
          refreshFailure: failure,
          resetSinceReading: usageResetSinceReading(limits, now),
          session: pickSession(stripWindows, now),
          weeklies: orderedWeeklies,
          windows: limits.windows.map((w) => toRow(w, now)),
          checkedAt: parseCheckedAt(limits.checkedAt),
          resetCredits: limits.resetCredits
            ? { credits: limits.resetCredits, input: { instanceId: provider.instanceId } }
            : null,
          balance: null,
          instanceId: provider.instanceId,
        });
        continue;
      }
      const notice = placeholderNotice(provider, title);
      const final =
        limits?.unavailable?.reason === "unsupported" || provider.auth.status === "unauthenticated";
      cards.push({
        driver,
        title,
        plan: provider.auth.label,
        status: final ? "unavailable" : "not-reported",
        notice,
        refreshFailure: null,
        session: null,
        weeklies: [],
        windows: [],
        checkedAt: parseCheckedAt(limits?.checkedAt),
        resetCredits: null,
        balance: null,
        instanceId: provider.instanceId,
      });
    }
  }
  return cards;
}

/**
 * Every shown instance of a driver that can have several accounts: the first
 * account (instance id = driver id) first, then the others by name.
 */
function accountInstances(
  providers: ReadonlyArray<ServerProvider>,
  driver: UsageCardDriver,
  hidden: ReadonlySet<string>,
): ServerProvider[] {
  return providers
    .filter(
      (provider) =>
        provider.driver === driver &&
        provider.enabled &&
        provider.installed &&
        !hidden.has(provider.instanceId),
    )
    .sort((a, b) => {
      if (a.instanceId === driver) return -1;
      if (b.instanceId === driver) return 1;
      return (a.displayName ?? a.instanceId).localeCompare(b.displayName ?? b.instanceId);
    });
}

/**
 * The DeepSeek card: the prepaid balance, or the quiet reason there is none.
 * A reading keeps showing while the newest one fails (the server sends the
 * last good numbers with `status: "failed"`), so `refreshFailure` says the
 */
function deepSeekCard(provider: ProviderWithUsageBalance, title: string): UsageCard {
  const usageBalance = provider.usageBalance;
  // The server writes `balance` only when it has numbers to show: the newest
  // reading when it succeeded, the last good one when it did not.
  const reading = usageBalance?.balance;
  const failure = usageBalance?.status === "failed" ? (usageBalance.message ?? "") : null;
  const checkedAt = parseCheckedAt(usageBalance?.checkedAt);
  if (reading !== undefined) {
    // Our scan's own figure, from the same snapshot object as the balance, so
    // the usage sheet card and the Team card can never disagree on it. A
    // missing or unparseable `since` reads as no figure rather than a wrong one.
    const spentAt =
      usageBalance?.spent === undefined ? null : parseCheckedAt(usageBalance.spent.since);
    return {
      driver: "deepseek",
      title,
      plan: undefined,
      status: "ready",
      notice: null,
      refreshFailure: failure,
      session: null,
      weeklies: [],
      checkedAt,
      resetCredits: null,
      balance: {
        currency: reading.currency,
        total: reading.totalBalance,
        granted: reading.grantedBalance,
        toppedUp: reading.toppedUpBalance,
        isAvailable: reading.isAvailable,
        fetchedAt: parseCheckedAt(reading.fetchedAt),
        spent:
          usageBalance?.spent === undefined || spentAt === null
            ? null
            : { costUsd: usageBalance.spent.costUsd, sinceMs: spentAt },
      },
    };
  }
  const noKey = provider.auth.status === "unauthenticated";
  return {
    driver: "deepseek",
    title,
    plan: undefined,
    status: noKey ? "unavailable" : "not-reported",
    // No reading and no failure yet: leave the notice empty so the sheet's own
    // "Checking…" / "not read yet" wording covers the first probe.
    notice: noKey ? "No DeepSeek API key. Add one on the DeepSeek instance in Settings." : failure,
    refreshFailure: null,
    session: null,
    weeklies: [],
    checkedAt,
    resetCredits: null,
    balance: null,
  };
}

/**
 * A money figure in the provider's own currency: `$12.34` for USD, short
 * where the amount is large; anything else is shown with its own code
 * (`12.34 CNY`), never converted behind the owner's back.
 */
export function formatBalanceAmount(amount: number, currency: string): string {
  const value = Number.isFinite(amount) ? amount : 0;
  const code = currency.trim().toUpperCase();
  return code === "USD" ? formatUsd(value) : `${value.toFixed(2)} ${code || currency}`;
}

const SPENT_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

/** "10 Oct", or "10 Oct 2025" when not the current year: the Team card's own day style. */
function formatSpentSince(sinceMs: number, nowMs: number): string {
  // oxlint-disable-next-line effecttsgo/global-date -- Local calendar fields (day, month, year) for display.
  const since = new Date(sinceMs);
  const label = `${since.getDate()} ${SPENT_MONTHS[since.getMonth()] ?? ""}`;
  // oxlint-disable-next-line effecttsgo/global-date -- Local calendar fields (day, month, year) for display.
  return since.getFullYear() === new Date(nowMs).getFullYear()
    ? label
    : `${label} ${since.getFullYear()}`;
}

/**
 * The DeepSeek spent figure as one line, used verbatim by the usage sheet card
 * and the Team card so the two surfaces read identically: `Spent $0.97 since
 * 10 Oct`. With no records to price it says so plainly, in the same words on
 */
export function deepSeekSpendText(spent: UsageBalanceSpend | null, now: number): string {
  if (spent === null) return "No DeepSeek spend recorded yet.";
  return `Spent ${formatUsd(spent.costUsd)} since ${formatSpentSince(spent.sinceMs, now)}`;
}

/** "Couldn't refresh" (the server named no reason) or "Couldn't refresh · <reason>". */
export function refreshFailureText(failure: string | null): string | null {
  if (failure === null) return null;
  return failure === "" ? "Couldn't refresh" : `Couldn't refresh · ${failure}`;
}

/** "Couldn't refresh · <reason>" for a card showing an older reading, else null. */
export function usageRefreshFailureText(card: UsageCard): string | null {
  return refreshFailureText(card.refreshFailure);
}

/** The DeepSeek balance line the Team screen shows under its totals. */
export interface UsageBalanceLine {
  readonly balance: UsageBalanceView;
  /** The newest balance read failed; the numbers are the last good ones. */
  readonly failure: string | null;
}

/**
 * The balance line for the Team token usage card, or null when there is no
 * DeepSeek instance, no key, or no reading yet. Same selection as the usage
 * sheet's own DeepSeek card, so both surfaces agree on what is shown.
 */
export function selectDeepSeekBalanceLine(
  providers: ReadonlyArray<ServerProvider>,
  now: number,
): UsageBalanceLine | null {
  const card = selectUsageCards(providers, now).find((entry) => entry.driver === "deepseek");
  return card?.balance ? { balance: card.balance, failure: card.refreshFailure } : null;
}

/**
 * Whether opening the sheet should probe before believing what it shows.
 * The sheet renders the provider snapshot the app already had, and a snapshot
 * taken before any probe carries no windows at all — which used to render as
 */
export const USAGE_STALE_AFTER_MS = 60_000;

export function usageNeedsRefreshOnOpen(cards: readonly UsageCard[], now: number): boolean {
  if (cards.length === 0) return true;
  return cards.some(
    (card) =>
      card.status !== "unavailable" &&
      (card.checkedAt === null || now - card.checkedAt > USAGE_STALE_AFTER_MS),
  );
}

/**
 * The Bots list's own first reading. The server probes usage once at startup
 * and then on its five-minute cadence, but a startup probe that could not read
 * usage (the CLI is cold, the machine busy) leaves every bar reading "Not
 */
export const USAGE_AUTO_PROBE_MIN_GAP_MS = 5 * 60_000;

export function usageAutoProbeDue(input: {
  readonly cards: readonly UsageCard[];
  readonly now: number;
  /** When this page last asked for a probe on its own, or null if it has not. */
  readonly lastProbeAt: number | null;
  /** True until the first providers have been looked at on this page. */
  readonly firstLoad: boolean;
}): boolean {
  if (input.cards.length === 0) return false;
  if (input.lastProbeAt !== null && input.now - input.lastProbeAt < USAGE_AUTO_PROBE_MIN_GAP_MS) {
    return false;
  }
  // A probe that failed just now still carries a fresh `checkedAt`, so the
  // sheet's staleness rule alone would call it current: a card with no
  // reading, or one whose newest refresh failed, is due whenever it is seen.
  if (
    input.cards.some(
      (card) =>
        card.status === "not-reported" ||
        card.refreshFailure !== null ||
        card.resetSinceReading === true,
    )
  ) {
    return true;
  }
  return input.firstLoad && usageNeedsRefreshOnOpen(input.cards, input.now);
}

/**
 * What a card that has never been read should say (a card with a reading keeps
 * its bars; see `selectUsageCards`).
 * A probe in flight says so rather than reporting an absence as a fact: the
 */
export function usageCardEmptyText(
  card: UsageCard,
  options: { readonly checking: boolean },
): string {
  if (card.status === "unavailable") {
    return card.notice ?? "This account has no subscription limits.";
  }
  if (options.checking && card.notice === null) return "Checking…";
  return card.notice ?? "Not read yet. Usage shows once the first check finishes.";
}
