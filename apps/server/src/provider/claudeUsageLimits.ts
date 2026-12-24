import type { SDKControlGetUsageResponse, SDKRateLimitInfo } from "@anthropic-ai/claude-agent-sdk";
import type {
  ProviderUsageLimitsUpdate,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";
import { claudeScopedWindowId } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import { windowHasReset } from "@t3tools/shared/personalUsageLimits";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";

const SESSION_MINS = 5 * 60;
const WEEK_MINS = 7 * 24 * 60;
/** Epoch seconds a real window can still end at; a millisecond value is not one. */
const MIN_RESET_EPOCH_SECONDS = 1_000_000_000;
const MAX_RESET_EPOCH_SECONDS = 10_000_000_000;

const WINDOWS: Readonly<
  Record<string, Pick<ServerProviderUsageWindow, "kind" | "label" | "windowDurationMins">>
> = {
  five_hour: { kind: "session", label: "Session", windowDurationMins: SESSION_MINS },
  seven_day: { kind: "weekly", label: "Weekly", windowDurationMins: WEEK_MINS },
};

/** Reuse probed display names for streamed bucket types so mid-turn updates target the same row. */
const OVERAGE_INCLUDED_EVENT_TYPE = "seven_day_overage_included";

// The SDK does not yet type the spend budget returned by `get_usage`.
const SpendMoney = Schema.Struct({
  amount_minor: Schema.Natural,
  currency: Schema.NonEmptyString,
  exponent: Schema.Natural,
});
const decodeSpendBudget = Schema.decodeUnknownOption(
  Schema.Struct({ enabled: Schema.Boolean, used: SpendMoney, limit: SpendMoney }),
);

export interface ClaudeScopedLimitNames {
  readonly overageIncluded: string | undefined;
}

export const makeClaudeScopedLimitNames = Ref.make<ClaudeScopedLimitNames>({
  overageIncluded: undefined,
});

function scopedWindow(
  displayName: string,
  usedPercent: number,
  resetsAt: string | undefined,
): ServerProviderUsageWindow {
  return {
    id: claudeScopedWindowId(displayName),
    kind: "weekly",
    label: displayName,
    windowDurationMins: WEEK_MINS,
    usedPercent: clampPercent(usedPercent),
    ...(resetsAt ? { resetsAt } : {}),
  };
}

function percentFromAmounts(used: number | null | undefined, limit: number | null | undefined) {
  if (
    typeof used !== "number" ||
    typeof limit !== "number" ||
    !Number.isFinite(used) ||
    !Number.isFinite(limit) ||
    used < 0 ||
    limit <= 0
  ) {
    return undefined;
  }
  const percent = (used / limit) * 100;
  return Number.isFinite(percent) ? clampPercent(percent) : undefined;
}

function readSpendPercent(rateLimits: NonNullable<SDKControlGetUsageResponse["rate_limits"]>) {
  const spend = Option.getOrUndefined(
    decodeSpendBudget((rateLimits as { readonly spend?: unknown }).spend),
  );
  // Minor-unit ratios require matching currency and scale; spend.percent is rounded.
  if (
    spend?.enabled &&
    spend.used.currency.trim().length > 0 &&
    spend.used.currency.trim() === spend.limit.currency.trim() &&
    spend.used.exponent === spend.limit.exponent
  ) {
    const percent = percentFromAmounts(spend.used.amount_minor, spend.limit.amount_minor);
    if (percent !== undefined) return percent;
  }

  const extra = rateLimits.extra_usage;
  if (extra?.is_enabled !== true) return undefined;
  const percent = percentFromAmounts(extra.used_credits, extra.monthly_limit) ?? extra.utilization;
  return typeof percent === "number" && Number.isFinite(percent) && percent >= 0
    ? clampPercent(percent)
    : undefined;
}

/**
 * `model_scoped` shipped in the CLI after the SDK typings we pin, so it is
 * read structurally until the `.d.ts` catches up.
 */
interface ModelScopedWindow {
  readonly display_name: string;
  readonly utilization: number | null;
  readonly resets_at: string | null;
}

function readModelScoped(rateLimits: object): ReadonlyArray<ModelScopedWindow> {
  const raw = (rateLimits as { readonly model_scoped?: unknown }).model_scoped;
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (entry): entry is ModelScopedWindow =>
      typeof entry === "object" &&
      entry !== null &&
      typeof (entry as ModelScopedWindow).display_name === "string",
  );
}

function isoFromEpochSeconds(value: number | undefined): string | undefined {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return undefined;
  const dt = DateTime.make(value * 1000);
  return Option.isSome(dt) ? DateTime.formatIso(dt.value) : undefined;
}

function isoFromString(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const dt = DateTime.make(value);
  return Option.isSome(dt) ? DateTime.formatIso(dt.value) : undefined;
}

function makeWindow(
  id: keyof typeof WINDOWS & string,
  usedPercent: number,
  resetsAt: string | undefined,
): ServerProviderUsageWindow {
  const window = WINDOWS[id]!;
  return {
    id,
    ...window,
    usedPercent: clampPercent(usedPercent),
    ...(resetsAt ? { resetsAt } : {}),
  };
}

/** The row a streamed bucket updates; the overage-included bucket has no row until a probe names its model. */
function streamedWindow(
  type: string,
  usedPercent: number,
  resetsAt: string | undefined,
  names: ClaudeScopedLimitNames,
): ServerProviderUsageWindow | undefined {
  if (Object.hasOwn(WINDOWS, type)) return makeWindow(type, usedPercent, resetsAt);
  if (type === OVERAGE_INCLUDED_EVENT_TYPE && names.overageIncluded) {
    return scopedWindow(names.overageIncluded, usedPercent, resetsAt);
  }
  return undefined;
}

/**
 * `unifiedWindows` shipped in the CLI after the SDK typings we pin, so it is
 * read structurally until the `.d.ts` catches up. Events after a reset carry
 * every window there and omit the top-level `utilization`.
 */
function readUnifiedWindows(
  info: SDKRateLimitInfo,
  names: ClaudeScopedLimitNames,
): ReadonlyArray<ServerProviderUsageWindow> {
  const raw = (info as { readonly unifiedWindows?: unknown }).unifiedWindows;
  if (typeof raw !== "object" || raw === null) return [];
  const windows: ServerProviderUsageWindow[] = [];
  for (const [type, entry] of Object.entries(raw)) {
    if (typeof entry !== "object" || entry === null) continue;
    const { utilization, resetsAt } = entry as {
      readonly utilization?: unknown;
      readonly resetsAt?: unknown;
    };
    if (typeof utilization !== "number" || !Number.isFinite(utilization)) continue;
    if (
      typeof resetsAt === "number" &&
      (!Number.isFinite(resetsAt) ||
        resetsAt < MIN_RESET_EPOCH_SECONDS ||
        resetsAt > MAX_RESET_EPOCH_SECONDS)
    ) {
      continue;
    }
    const window = streamedWindow(
      type,
      utilization * 100,
      isoFromEpochSeconds(typeof resetsAt === "number" ? resetsAt : undefined),
      names,
    );
    if (window) windows.push(window);
  }
  return windows;
}

/**
 * Stream utilization is 0-1. Drop unnamed overage buckets until probed to avoid unreconcilable rows.
 * An event a request produced names the window that decided it. Before a turn's init the CLI
 * resends its cached last event without one, and that older reading must not replace newer ones.
 */
export function claudeRateLimitEventToUpdate(
  info: SDKRateLimitInfo,
  names: ClaudeScopedLimitNames,
): ProviderUsageLimitsUpdate | undefined {
  if (info.rateLimitType === undefined) return undefined;
  const unifiedWindows = readUnifiedWindows(info, names);
  if (unifiedWindows.length > 0) {
    return { windows: unifiedWindows };
  }
  const type: string | undefined = info.rateLimitType;
  if (!type || typeof info.utilization !== "number") {
    return undefined;
  }
  const window = streamedWindow(
    type,
    info.utilization * 100,
    isoFromEpochSeconds(info.resetsAt),
    names,
  );
  return window ? { windows: [window] } : undefined;
}

/** get_usage percentages are already 0-100. */
export function claudeUsageResponseToLimits(input: {
  readonly response: Pick<SDKControlGetUsageResponse, "rate_limits_available" | "rate_limits">;
  readonly checkedAt: string;
}): { readonly limits: ServerProviderUsageLimits; readonly names: ClaudeScopedLimitNames } {
  const { response, checkedAt } = input;
  if (!response.rate_limits_available || !response.rate_limits) {
    return {
      limits: makeUnavailableUsageLimits({
        checkedAt,
        reason: response.rate_limits_available ? "probeFailed" : "unsupported",
      }),
      names: { overageIncluded: undefined },
    };
  }
  const windows: ServerProviderUsageWindow[] = [];
  for (const id of Object.keys(WINDOWS)) {
    const window = response.rate_limits[id as "five_hour" | "seven_day"];
    if (!window || typeof window.utilization !== "number") continue;
    windows.push(makeWindow(id, window.utilization, isoFromString(window.resets_at)));
  }
  // The CLI's overage allowlist currently has one model; events refer to its first entry.
  let overageIncluded: string | undefined;
  for (const entry of readModelScoped(response.rate_limits)) {
    if (typeof entry.utilization !== "number") continue;
    windows.push(
      scopedWindow(entry.display_name, entry.utilization, isoFromString(entry.resets_at)),
    );
    overageIncluded ??= entry.display_name;
  }
  const spendPercent = readSpendPercent(response.rate_limits);
  const extra = response.rate_limits.extra_usage;
  if (spendPercent !== undefined) {
    windows.push({
      id: "monthly_spend",
      kind: "monthly",
      label: "Monthly spend",
      usedPercent: spendPercent,
    });
  }
  return {
    limits: {
      ...makeUsageLimits({ checkedAt, windows }),
      ...(extra?.is_enabled && extra.monthly_limit === 0 ? { zeroSpendCap: true } : {}),
    },
    names: { overageIncluded },
  };
}

export const recordClaudeUsageResponse = (
  namesRef: Ref.Ref<ClaudeScopedLimitNames>,
  input: Parameters<typeof claudeUsageResponseToLimits>[0],
): Effect.Effect<ServerProviderUsageLimits> => {
  const { limits, names } = claudeUsageResponseToLimits(input);
  return Ref.set(namesRef, names).pipe(Effect.as(limits));
};

/**
 * A cached `get_usage` response names a window whose reset has passed, so it
 * no longer says what is used: the next read must go to the CLI. Without this
 * the capabilities cache could hand the re-read after a reset the spent
 * reading from before it, stamped as new.
 */
export function claudeUsageResponseHasPassedReset(
  response: Pick<SDKControlGetUsageResponse, "rate_limits_available" | "rate_limits">,
  nowMs: number,
): boolean {
  const { limits } = claudeUsageResponseToLimits({
    response,
    // Only the windows are read here; the stamp is not used.
    checkedAt: "1970-01-01T00:00:00.000Z",
  });
  return limits.windows.some((window) => windowHasReset(window, nowMs));
}
