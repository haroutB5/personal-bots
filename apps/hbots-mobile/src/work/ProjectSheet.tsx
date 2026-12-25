import {
  formatSpan,
  goalChatLine,
  type GoalChatLookup,
  type ProjectCard,
} from "@hbots/personal-client/work/projectCards";
import {
  goalOwnerActions,
  type GoalOwnerActionOption,
} from "@hbots/personal-client/work/goalOwnerActions";
import {
  buildGoalTimeline,
  goalTimelineTime,
  GOAL_TIMELINE_SHOWN,
} from "@hbots/personal-client/work/goalTimeline";
import type { GoalNowRow } from "@hbots/personal-client/work/nowLine";
import { taskDisplayTitle } from "@hbots/personal-client/work/taskPresentation";
import type {
  PersonalBot,
  PersonalProject,
  PersonalProjectHistoryResult,
  PersonalProjectOwnerAction,
  PersonalTask,
} from "@t3tools/contracts";
import { useEffect, useRef, useState } from "react";
import { displayTimeZone } from "@hbots/personal-client/time/displayTimeZone";
import { Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { confirmDestructive } from "../components/confirmDestructive";
import { SheetAction, SheetShell } from "../sheets/SheetShell";
import { tokens } from "../shell/tokens";
import { makeOwnerActionGate } from "./goalOwnerRun";
import { GoalOwnerLine, GoalRow } from "./ProjectCards";
import { foldForProject, foldedGoal, toggledFold, type ProjectSheetFold } from "./projectSheetFold";
import { sheetBodyMaxHeight } from "./projectSheetLayout";

const STEP_MARK = { done: "✓", doing: "●", todo: "○" } as const;

const clock = (value: number) =>
  new Date(value).toLocaleString([], {
    timeZone: displayTimeZone(),
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
  });

const statusLabel = (status: string) => status.replaceAll("_", " ");

export function ProjectSheet({
  card,
  project,
  rows,
  history,
  tasks,
  botMap,
  chatTitles,
  chats,
  nowMs,
  onClose,
  onOpenTask,
  onOpenChat,
  onOwnerAction,
}: {
  readonly card: ProjectCard | undefined;
  /** The full project, for the timeline's opening and closing lines. */
  readonly project: PersonalProject | null;
  /** Live work under this goal, from the Work tab's own rows. */
  readonly rows: ReadonlyArray<GoalNowRow>;
  /** Null while the history read has no data, including on an old server. */
  readonly history: PersonalProjectHistoryResult | null;
  readonly tasks: ReadonlyMap<string, PersonalTask> | null;
  readonly botMap: ReadonlyMap<string, PersonalBot>;
  readonly chatTitles: ReadonlyMap<string, string>;
  readonly chats: ReadonlyMap<string, GoalChatLookup>;
  readonly nowMs: number;
  readonly onClose: () => void;
  readonly onOpenTask: (taskId: string) => void;
  readonly onOpenChat: (botId: string, threadId: string) => void;
  /** Done, Snooze 1 day or Drop on the step the owner saw: null once the server took it, else what to show. */
  readonly onOwnerAction: (
    projectId: string,
    action: PersonalProjectOwnerAction,
    stepLabel: string | undefined,
  ) => Promise<string | null>;
}) {
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const [lastFold, setFold] = useState<ProjectSheetFold>(() => foldedGoal(null));
  const fold = foldForProject(lastFold, card?.projectId ?? null);
  if (fold !== lastFold) setFold(fold);
  const { showAll, tasksOpen } = fold;
  // Kept per goal, so a reply for one goal never shows on another. The gate takes a
  // goal on the tap itself, so a double tap never sends twice.
  const [gate] = useState(makeOwnerActionGate);
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());
  const shownProjectId = useRef<string | null>(null);
  useEffect(() => {
    shownProjectId.current = card?.projectId ?? null;
  });
  const [ownerError, setOwnerError] = useState<{
    readonly projectId: string;
    readonly message: string;
  } | null>(null);
  const ownerActions =
    card === undefined ? [] : goalOwnerActions(card, (untilMs) => clock(untilMs), nowMs);
  const shownError =
    ownerError !== null && ownerError.projectId === card?.projectId ? ownerError.message : null;
  const busy = card !== undefined && pending.has(card.projectId);
  const runOwnerAction = (option: GoalOwnerActionOption) => {
    if (card === undefined) return;
    const projectId = card.projectId;
    const stepLabel = card.ownerWait?.stepLabel;
    void gate.run(projectId, async () => {
      if (option.confirm !== null) {
        const confirmed = await confirmDestructive(
          option.confirm.message,
          option.confirm.confirmLabel,
        );
        if (!confirmed) return;
      }
      setPending((ids) => new Set(ids).add(projectId));
      setOwnerError(null);
      try {
        const message = await onOwnerAction(projectId, option.action, stepLabel);
        // Taken: close, but a late answer only while the sheet still shows that goal.
        if (message !== null) setOwnerError({ projectId, message });
        else if (shownProjectId.current === projectId) onClose();
      } finally {
        setPending((ids) => {
          const next = new Set(ids);
          next.delete(projectId);
          return next;
        });
      }
    });
  };
  const lead = card === undefined ? undefined : botMap.get(card.leadBotId);
  const owner =
    card === undefined
      ? null
      : goalChatLine({
          leadBotId: card.leadBotId,
          threadId: card.threadId,
          bot: botMap.get(card.leadBotId),
          chats,
        });
  const openThreadId = owner?.threadId ?? null;
  const numbered = (card?.steps ?? []).map((step, position) => ({
    key: `step-${position}`,
    number: position + 1,
    step,
  }));
  const timeline =
    project === null || history === null
      ? []
      : buildGoalTimeline({
          project,
          history: history.history,
          tasks: history.tasks,
          botName: (botId) => botMap.get(botId)?.name ?? "Removed bot",
        });
  const shown = showAll ? timeline : timeline.slice(0, GOAL_TIMELINE_SHOWN);
  const allTasks =
    history === null
      ? (card?.activeTaskIds.flatMap((taskId) => {
          const task = tasks?.get(taskId);
          return task === undefined ? [] : [task];
        }) ?? [])
      : history.tasks;
  return (
    <SheetShell visible={card !== undefined} title={card?.name ?? "Project"} onClose={onClose}>
      {card === undefined ? null : (
        <ScrollView
          style={{ maxHeight: sheetBodyMaxHeight(height, insets.bottom) }}
          contentContainerStyle={styles.scrollBody}
        >
          <View style={styles.detail} testID="project-sheet">
            {owner === null ? null : (
              <GoalOwnerLine
                line={owner}
                bot={botMap.get(owner.botId)}
                testID="project-sheet-owner"
                onOpenChat={(botId, threadId) => {
                  onClose();
                  onOpenChat(botId, threadId);
                }}
              />
            )}
            <Text style={styles.line} maxFontSizeMultiplier={1.6}>
              Kept by {lead?.name ?? "a removed lead"}
            </Text>
            <Text style={styles.estimate} maxFontSizeMultiplier={1.6}>
              {card.estimateLabel}
            </Text>
            {card.ownerWait === null ? null : (
              <Text style={styles.waitLine} maxFontSizeMultiplier={1.6} testID="project-sheet-wait">
                {`“${card.ownerWait.stepLabel}” needs you`}
                {card.ownerWait.sinceMs === null
                  ? ""
                  : ` · since ${goalTimelineTime(card.ownerWait.sinceMs, nowMs)}`}
                {card.ownerWait.snoozedUntilMs === null
                  ? ""
                  : ` · snoozed until ${clock(card.ownerWait.snoozedUntilMs)}`}
              </Text>
            )}
            {card.estimate === null ? null : (
              <Text style={styles.line} maxFontSizeMultiplier={1.6}>
                Due {clock(card.estimate.dueMs)} · estimated{" "}
                {formatSpan(nowMs - card.estimate.estimatedMs)} ago
              </Text>
            )}
          </View>
          {ownerActions.length === 0 ? null : (
            <View testID="project-sheet-owner-actions">
              {ownerActions.map((option) => (
                <SheetAction
                  key={option.action}
                  label={busy ? `${option.label}…` : option.label}
                  detail={option.detail}
                  danger={option.danger}
                  disabled={busy}
                  testID={`project-sheet-${option.action}`}
                  onPress={() => runOwnerAction(option)}
                />
              ))}
              {shownError === null ? null : (
                <Text
                  style={styles.ownerError}
                  maxFontSizeMultiplier={1.6}
                  accessibilityLiveRegion="polite"
                  testID="project-sheet-owner-error"
                >
                  {shownError}
                </Text>
              )}
            </View>
          )}
          <View style={styles.detail}>
            {card.why === null ? null : (
              <View style={styles.block}>
                <Text style={styles.heading} maxFontSizeMultiplier={1.3}>
                  Why
                </Text>
                <Text style={styles.body} maxFontSizeMultiplier={1.6}>
                  {card.why}
                </Text>
              </View>
            )}
            <View style={styles.block}>
              <Text style={styles.heading} maxFontSizeMultiplier={1.3}>
                Plan
              </Text>
              <View style={styles.steps}>
                {numbered.map(({ key, number, step }) => (
                  <Text
                    key={key}
                    style={[
                      styles.step,
                      step.state === "doing"
                        ? styles.stepDoing
                        : step.state === "done"
                          ? styles.stepDone
                          : null,
                    ]}
                    maxFontSizeMultiplier={1.6}
                  >
                    {STEP_MARK[step.state]} {number}. {step.label}
                  </Text>
                ))}
              </View>
            </View>
            <View style={styles.block}>
              <Text style={styles.heading} maxFontSizeMultiplier={1.3}>
                On it now
              </Text>
              {rows.length === 0 ? (
                <Text style={styles.line} maxFontSizeMultiplier={1.6}>
                  Nobody on it
                </Text>
              ) : (
                rows.map((row) => (
                  <GoalRow
                    key={row.bar.id}
                    row={row}
                    bot={botMap.get(row.bar.botId)}
                    onSelect={() => {
                      const taskId = row.bar.taskId;
                      onClose();
                      if (taskId !== null) onOpenTask(taskId);
                    }}
                  />
                ))
              )}
            </View>
            {history === null ? null : (
              <View style={styles.block}>
                <Text style={styles.heading} maxFontSizeMultiplier={1.3}>
                  What happened
                </Text>
                {shown.length === 0 ? (
                  <Text style={styles.line} maxFontSizeMultiplier={1.6}>
                    Nothing yet.
                  </Text>
                ) : (
                  shown.map((entry) => (
                    <Text key={entry.key} style={styles.event} maxFontSizeMultiplier={1.6}>
                      <Text style={styles.eventTime}>{goalTimelineTime(entry.atMs, nowMs)}</Text>
                      {` ${entry.text}`}
                    </Text>
                  ))
                )}
                {timeline.length <= GOAL_TIMELINE_SHOWN ? null : (
                  <Pressable
                    onPress={() => setFold((current) => toggledFold(current, "showAll"))}
                    accessibilityRole="button"
                    accessibilityState={{ expanded: showAll }}
                    testID="project-sheet-show-all"
                    style={styles.fold}
                  >
                    <Text style={styles.foldHint} maxFontSizeMultiplier={1.3}>
                      {showAll ? "Show less" : "Show all"}
                    </Text>
                  </Pressable>
                )}
              </View>
            )}
          </View>
          {history === null ? (
            allTasks.map((task) => (
              <SheetAction
                key={task.taskId}
                label={taskDisplayTitle(task, chatTitles)}
                detail={`${botMap.get(task.botId)?.name ?? "Removed bot"} · ${statusLabel(task.status)}`}
                onPress={() => {
                  onClose();
                  onOpenTask(task.taskId);
                }}
              />
            ))
          ) : (
            <SheetAction
              label={`All tasks (${allTasks.length})`}
              detail={tasksOpen ? "Hide" : "Show"}
              onPress={() => setFold((current) => toggledFold(current, "tasksOpen"))}
            />
          )}
          {history !== null && tasksOpen
            ? allTasks.map((task) => (
                <SheetAction
                  key={task.taskId}
                  label={taskDisplayTitle(task, chatTitles)}
                  detail={`${botMap.get(task.botId)?.name ?? "Removed bot"} · ${statusLabel(task.status)}`}
                  onPress={() => {
                    onClose();
                    onOpenTask(task.taskId);
                  }}
                />
              ))
            : null}
          {openThreadId === null ? null : (
            <SheetAction
              label={`Open ${lead?.name ?? "lead"} chat`}
              onPress={() => {
                const threadId = openThreadId;
                onClose();
                if (threadId !== null) onOpenChat(card.leadBotId, threadId);
              }}
            />
          )}
        </ScrollView>
      )}
    </SheetShell>
  );
}

const styles = StyleSheet.create({
  detail: { paddingHorizontal: 20, paddingBottom: 8, gap: 4 },
  scrollBody: { paddingBottom: 8 },
  line: { color: tokens.textSecondary, fontSize: 13 },
  estimate: { color: tokens.text, fontSize: 15, fontWeight: "600" },
  waitLine: { color: tokens.reviewText, fontSize: 13 },
  ownerError: { color: tokens.danger, fontSize: 13, paddingHorizontal: 20, paddingVertical: 6 },
  block: { marginTop: 10, gap: 4 },
  heading: { color: tokens.text, fontSize: 13, fontWeight: "700" },
  body: { color: tokens.textSecondary, fontSize: 14 },
  steps: { gap: 6 },
  step: { color: tokens.textTertiary, fontSize: 14 },
  stepDone: { color: tokens.textSecondary },
  stepDoing: { color: tokens.working, fontWeight: "600" },
  event: { color: tokens.textSecondary, fontSize: 13 },
  eventTime: { color: tokens.textTertiary, fontVariant: ["tabular-nums"] },
  fold: { minHeight: 36, justifyContent: "center" },
  foldHint: { color: tokens.textSecondary, fontSize: 13, fontWeight: "600" },
});
