import { maskCommandText, maskCommandTextCut, type ProviderRequestKind } from "@t3tools/contracts";
import {
  derivePendingThreadRequests,
  type ThreadPendingApproval,
} from "@t3tools/client-runtime/state/thread-requests";

import type { QuestionProjection } from "./questionCards.ts";

/**
 * A pending tool call the agent's CLI stopped to ask about. Only pending ones are
 * cards, so the chat and the list's "Needs approval" always agree.
 */
export interface ToolApprovalCardItem {
  readonly requestId: string;
  readonly createdAt: string;
  readonly requestKind: ProviderRequestKind;
  /** What the tool would do, usually the full command line, masked but never cut short. */
  readonly detail: string | null;
  /**
   * Characters of a command too long to read in full (over `TOOL_APPROVAL_DETAIL_MAX_CHARS`)
   * that the card leaves out and says so; 0 when the card has all of it.
   */
  readonly detailCutChars: number;
  /** The CLI's own reason, when it gives one. */
  readonly reason: string | null;
  readonly appName: string | null;
  /** False when the provider can no longer take an answer (a restarted session). */
  readonly answerable: boolean;
  readonly supportsFeedback: boolean;
}

const TOOL_LABEL: Record<ProviderRequestKind, string> = {
  command: "Run a command",
  "file-read": "Read a file",
  "file-change": "Change a file",
  "mcp-elicitation": "Connector request",
  permission: "Permission change",
};

/** The card's one-line tool label, e.g. "Run a command". */
export function toolApprovalLabel(card: Pick<ToolApprovalCardItem, "requestKind" | "appName">) {
  const base = TOOL_LABEL[card.requestKind] ?? "Use a tool";
  return card.appName === null ? base : `${base} (${card.appName})`;
}

/** Commands longer than this start collapsed, with a "Show all" toggle. */
export const TOOL_APPROVAL_PREVIEW_CHARS = 240;

/** The collapsed preview of a long command, or the whole text when it is short. */
export function toolApprovalPreview(
  detail: string,
  expanded: boolean,
): { readonly text: string; readonly truncated: boolean } {
  if (expanded || detail.length <= TOOL_APPROVAL_PREVIEW_CHARS) {
    return { text: detail, truncated: false };
  }
  return { text: `${detail.slice(0, TOOL_APPROVAL_PREVIEW_CHARS).trimEnd()}…`, truncated: true };
}

/**
 * The longest command a card masks and shows in full. Masking is linear (about 40 ms a
 * megabyte on a laptop), so this is far past any real command; a longer one is cut, and the
 * card says how much it left out ("Command cut: 12,345 more characters").
 */
export const TOOL_APPROVAL_DETAIL_MAX_CHARS = 200_000;

/** The card line for a command cut short; null when it is whole. */
export function toolApprovalCutLine(card: Pick<ToolApprovalCardItem, "detailCutChars">) {
  if (card.detailCutChars <= 0) return null;
  const count = card.detailCutChars.toLocaleString("en-US");
  return `Command cut: ${count} more character${card.detailCutChars === 1 ? "" : "s"} not shown`;
}

// The cards are derived again on each event while an approval waits: mask each command once.
const maskedDetails = new Map<string, { readonly text: string; readonly cutChars: number }>();
const MASKED_DETAILS_LIMIT = 16;

/**
 * The command masked, and how much of it the card leaves off: everything past what it shows,
 * counted in the command as given (`maskCommandTextCut`), not its length past the limit.
 */
function maskedDetail(raw: string): { readonly text: string; readonly cutChars: number } {
  const cached = maskedDetails.get(raw);
  if (cached !== undefined) return cached;
  const masked = maskCommandTextCut(raw, { max: TOOL_APPROVAL_DETAIL_MAX_CHARS });
  if (maskedDetails.size >= MASKED_DETAILS_LIMIT) maskedDetails.clear();
  maskedDetails.set(raw, masked);
  return masked;
}

export function toolApprovalCardFromPending(approval: ThreadPendingApproval): ToolApprovalCardItem {
  // The owner reads what would run, all of it; a credential in it shows as [hidden].
  const raw = approval.detail?.trim() ?? "";
  const { text: detail, cutChars } = maskedDetail(raw);
  const reason = maskCommandText(approval.reason?.trim() ?? "");
  return {
    requestId: String(approval.requestId),
    createdAt: approval.createdAt,
    requestKind: approval.requestKind,
    detail: detail === "" ? null : detail,
    detailCutChars: cutChars,
    reason: reason === "" || reason === detail ? null : reason,
    appName: approval.appName ?? null,
    answerable: approval.responseCapability === "live",
    supportsFeedback: approval.supportsFeedback === true,
  };
}

/** Every approval this chat's projection is still waiting on, oldest first. */
export function deriveToolApprovalCards(
  projection: Pick<QuestionProjection, "runtimeRequests" | "turnItems"> | null,
): ReadonlyArray<ToolApprovalCardItem> {
  if (projection === null) return [];
  return derivePendingThreadRequests(projection)
    .approvals.map(toolApprovalCardFromPending)
    .toSorted((left, right) => left.createdAt.localeCompare(right.createdAt));
}

/** The feed row id of a tool-approval card, used to scroll the chat to it. */
export const toolApprovalCardItemId = (requestId: string): string => `tool-approval:${requestId}`;
