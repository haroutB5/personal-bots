import {
  isOrchestrationV2WorkActive,
  type ModelSelection,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2Subagent,
  type ServerProvider,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { botModelShortLabel, botModelWideLabel } from "../bots/botModelLabel.ts";

/**
 * The helpers (Claude subagents, Codex spawned agents, app-owned tasks) a
 * bot has running in this chat right now, for the small status under the chat
 * header (Harout, 5 Dec 2026: "add somewhere a status when helpers are
 * running, how many and what model and effort").
 */
export interface RunningHelper {
  readonly id: string;
  /** What the helper is doing, or null when its launch named nothing. */
  readonly title: string | null;
  /** "Sonnet 5.5 · M", or null when the model is unknown. */
  readonly modelLabel: string | null;
  /** "Sonnet 5.5 · Medium effort", for the list with room for words. */
  readonly wideLabel: string | null;
  readonly startedAtMs: number | null;
}

export interface HelperStatus {
  readonly helpers: ReadonlyArray<RunningHelper>;
  /** "2 helpers · Sonnet 5.5 M, Opus 5.5 H" */
  readonly chipText: string;
  readonly accessibilityLabel: string;
}

/** A provider session that can still have helpers working under it. */
const OPEN_SESSION_STATUSES: ReadonlySet<OrchestrationV2ProviderSession["status"]> = new Set([
  "starting",
  "ready",
  "running",
  "waiting",
]);

export interface HelperStatusInput {
  readonly threadId: string;
  readonly subagents: ReadonlyArray<OrchestrationV2Subagent>;
  readonly providerSessions: ReadonlyArray<Pick<OrchestrationV2ProviderSession, "status">>;
  readonly providers: ReadonlyArray<ServerProvider>;
}

function helperSelection(subagent: OrchestrationV2Subagent): ModelSelection | null {
  // The server files the helper's own model and effort here (corrected from
  // the stream once the helper speaks); an older record has only the model.
  if (subagent.modelSelection !== undefined) return subagent.modelSelection;
  if (subagent.model === null || subagent.model.trim() === "") return null;
  return { instanceId: subagent.providerInstanceId, model: subagent.model };
}

/** "Sonnet 5.5 · M" as the chip writes it: "Sonnet 5.5 M". */
function chipModel(label: string): string {
  return label.replace(/ · /g, " ");
}

/**
 * The helpers running in this chat, oldest first, or null when none is (the
 * status disappears). A helper counts only while the chat still has an open
 * provider session: a stopped or failed session cannot have one working, so a
 * record its stop never settled does not keep the status up.
 */
export function deriveHelperStatus(input: HelperStatusInput): HelperStatus | null {
  if (!input.providerSessions.some((session) => OPEN_SESSION_STATUSES.has(session.status))) {
    return null;
  }
  const running = input.subagents.filter(
    (subagent) =>
      String(subagent.threadId) === input.threadId && isOrchestrationV2WorkActive(subagent.status),
  );
  if (running.length === 0) return null;
  const helpers = running
    .map((subagent): RunningHelper => {
      const selection = helperSelection(subagent);
      const title = subagent.title?.trim() || null;
      return {
        id: String(subagent.id),
        title,
        modelLabel: selection === null ? null : botModelShortLabel(selection, input.providers),
        wideLabel: selection === null ? null : botModelWideLabel(selection, input.providers),
        startedAtMs:
          subagent.startedAt === null ? null : DateTime.toEpochMillis(subagent.startedAt),
      };
    })
    .toSorted(
      (left, right) =>
        (left.startedAtMs ?? Number.MAX_SAFE_INTEGER) -
          (right.startedAtMs ?? Number.MAX_SAFE_INTEGER) || left.id.localeCompare(right.id),
    );

  // Same model and effort twice reads "Sonnet 5.5 M ×2", in first-started order.
  const counts = new Map<string, number>();
  for (const helper of helpers) {
    const key = helper.modelLabel === null ? "model unknown" : chipModel(helper.modelLabel);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const models = [...counts].map(([label, count]) => (count > 1 ? `${label} ×${count}` : label));
  const noun = helpers.length === 1 ? "helper" : "helpers";
  const chipText = `${helpers.length} ${noun} · ${models.join(", ")}`;

  const spokenCounts = new Map<string, number>();
  for (const helper of helpers) {
    const key = (helper.wideLabel ?? "model unknown").replace(/ · /g, ", ");
    spokenCounts.set(key, (spokenCounts.get(key) ?? 0) + 1);
  }
  const spoken = [...spokenCounts]
    .map(([label, count]) => (count > 1 ? `${count} on ${label}` : label))
    .join("; ");
  return {
    helpers,
    chipText,
    accessibilityLabel: `${helpers.length} ${noun} running: ${spoken}. Shows the list.`,
  };
}
