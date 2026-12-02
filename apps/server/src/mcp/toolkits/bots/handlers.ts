import * as NodeCrypto from "node:crypto";

import {
  botFallbackActive,
  botTeam,
  DEFAULT_PERSONAL_BOT_TEAM,
  isBotOnTeam,
  PERSONAL_FALLBACK_REASON_DEEPSEEK_PEAK,
  PERSONAL_FALLBACK_REASON_SCHEDULE,
  PERSONAL_TASK_TERMINAL_STATUSES,
  PersonalTaskStatus,
  personalBotTeamLabel,
  personalSecretEnvVar,
  personalSecretPlaceholder,
  ThreadId,
  type PersonalBot,
  type PersonalBotId,
  type PersonalDelegationBrief,
  type PersonalProjectId,
  type PersonalTask,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

import { PersonalEngine } from "../../../personal/engine/PersonalEngine.ts";
import { PERSONAL_TASK_MESSAGE_ID_PREFIX } from "../../../personal/personalThreadTitles.ts";
import * as PersonalBotRepository from "../../../personal/PersonalBotRepository.ts";
import * as PersonalBrowser from "../../../personal/browser/PersonalBrowser.ts";
import * as PersonalGroupService from "../../../personal/groups/PersonalGroupService.ts";
import { isOwnerMessageId } from "../../../personal/leadBots/leadBotConfirm.ts";
import * as PersonalLeadBotService from "../../../personal/leadBots/PersonalLeadBotService.ts";
import * as PersonalProjectRepository from "../../../personal/projects/PersonalProjectRepository.ts";
import { autoGoalOf } from "../../../personal/projects/autoGoal.ts";
import { projectLine } from "../../../personal/projects/projectText.ts";
import * as PersonalSecretService from "../../../personal/secrets/PersonalSecretService.ts";
import {
  isServerOnlySecretName,
  serverOnlySecretNote,
} from "../../../personal/secrets/serverOnlySecrets.ts";
import * as PersonalLoginService from "../../../personal/secrets/PersonalLoginService.ts";
import * as PersonalLoginRequestService from "../../../personal/secrets/PersonalLoginRequestService.ts";
import { cleanNotifyMessage } from "../../../personal/push/notifyDecision.ts";
import * as PersonalTaskService from "../../../personal/tasks/PersonalTaskService.ts";
import { sessionIsBusy } from "../../../personal/tasks/taskSessionPolicy.ts";
import { renderWorkRecord } from "../../../personal/tasks/workRecord.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import {
  BotsToolError,
  BotsToolkit,
  BROWSER_HELP_REASON_MAX_LENGTH,
  type DelegateTaskInput,
  type TaskSummary,
} from "./tools.ts";

export const STEERED_NOTE =
  "Delivered into the task's running turn; the bot continues with it and keeps its progress. Its result still arrives on its own.";
export const STEER_QUEUED_NOTE =
  "The task cannot take the update into a turn right now (it has not started, is between turns or is waiting on background work). The update is queued and opens its next turn, so for a queued task it is part of the brief it starts with. stop_task drops it.";
export const STEER_REOPENED_NOTE =
  "The task had ended, so it is reopened in its own chat: the bot continues there from where it stopped, with your update. Its new result comes back to the task that delegated it, like the first one; end your turn now.";

/** How long after it ended a task outside the caller's current tree can still be reopened. */
export const REOPEN_WINDOW_MS = 24 * 60 * 60_000;

/**
 * A tool call is not a viewer session, so there is no session id to pass.
 * `status` only uses one to decide whether a *human* controller is this caller,
 * and a bot is never that, so any non-session value reads correctly here.
 */
const MCP_SESSION_ID = "mcp";

export const DELEGATE_NOTE =
  "You will receive the result in a follow-up message; end your turn now.";
export const DELEGATE_CONTINUE_NOTE =
  "The work goes into that chat as a new turn once the chat is idle (an archived chat reopens), and the bot answers with the earlier conversation in its context. You will receive the result in a follow-up message; end your turn now.";
export const LIST_BOT_CHATS_NOTE =
  "Newest first. Pass the chatId of the one the work follows up on as continueChatId in delegate_task; titles and times only, so pick by title and recency, and delegate without continueChatId if none fits.";
export const LIST_BOT_CHATS_DEFAULT_LIMIT = 10;
export const CALL_VOTE_NOTE =
  "The vote is open. Cast your own ballot now with cast_vote, then end your turn: the others answer in their own turns. Nothing happens until the user approves the result.";
export const CAST_VOTE_OPEN_NOTE =
  "Your ballot is recorded. Waiting on the other members; you cannot vote again.";
export const CAST_VOTE_DECIDED_NOTE =
  "Your ballot was the last one, so the vote is resolved and the user has been shown the tally. Do not act on the result: wait to be told it was approved.";
export const PENDING_CONFIRM_NOTE =
  "Not done yet: a Yes/No card in this chat asks Harout to confirm, and only his tap can approve it. Do not retry, rephrase or work around it. Tell him in one line what you asked for and end your turn; his answer arrives as a follow-up message.";
export const REQUEST_SECRET_NOTE =
  "Requested. The user will enter it in a secure form and choose whether it is brokered (you use it through secret_request and never see it) or an environment variable; you'll be resumed and told which. Never ask for it in chat.";
export const BROWSER_HELP_NOTE =
  "The user has been asked to take control from the browser panel in this chat. Tell them in one sentence what to do there, then end your turn. You continue automatically when they return control; do not ask them to tell you.";
export const DESKTOP_HELP_NOTE =
  "The user has been asked to approve it on the Computer screen in this chat. Tell them in one sentence what to do there, then end your turn. You continue automatically when they approve; do not ask them to tell you.";

/**
 * The help reason as the user sees it: one line, at most
 * `BROWSER_HELP_REASON_MAX_LENGTH` characters, ending in an ellipsis when cut.
 * Counted in code points so an emoji is never split in half.
 */
export const shortenBrowserHelpReason = (reason: string): string => {
  const characters = Array.from(reason.replace(/\s+/g, " ").trim());
  if (characters.length <= BROWSER_HELP_REASON_MAX_LENGTH) {
    return characters.join("");
  }
  return `${characters
    .slice(0, BROWSER_HELP_REASON_MAX_LENGTH - 1)
    .join("")
    .trimEnd()}…`;
};

const toolError = (reason: string) => new BotsToolError({ reason });

export const PROJECTS_LEAD_ONLY = "Only a team lead keeps projects.";

export const NOTIFY_USER_NO_TASK =
  "This chat is not running a task or a routine, so notify_user does nothing here: the user is already notified when you reply in a chat. Nothing was recorded.";

/** What a notify_user call will do, given the routine's mode (null: not a routine run). */
export const notifyUserNote = (
  mode: "always" | "bot_decides" | "never" | null,
  notify: boolean,
): string => {
  if (mode === "bot_decides") {
    return notify
      ? "Recorded: the user will be notified when this run finishes, with your message. Calling it again replaces this."
      : "Recorded: no notification will be sent for this run. Calling it again replaces this.";
  }
  if (mode === "never") {
    return "Recorded, but this routine is set to never notify, so completed runs stay silent whatever you say. A failed run still notifies.";
  }
  return notify
    ? "Recorded: this run notifies the user when it finishes, and your message is the notification text."
    : "Recorded, but this run notifies the user whatever you say; notify false only changes anything on a routine set to 'bot decides'.";
};

const PERSONAL_TASK_STATUSES_OPEN = PersonalTaskStatus.literals.filter(
  (status) => !PERSONAL_TASK_TERMINAL_STATUSES.includes(status),
);

/** The service errors carry messages written for people; they read fine to a model too. */
const readable = (error: { readonly message: string }) => toolError(error.message);

/**
 * Same bot + objective in the same turn is one delegation, however often the model
 * retries. Into a chat, the chat is part of the identity: the same words handed to
 * two chats are two tasks. Without a chat the key is what it always was.
 */
export const delegationIdempotencyKey = (
  turnId: string,
  targetBotId: string,
  objective: string,
  continueChatId?: string,
) =>
  `delegate:${turnId}:${targetBotId}:${NodeCrypto.createHash("sha256")
    .update(continueChatId === undefined ? objective : `${continueChatId}\n${objective}`)
    .digest("hex")
    .slice(0, 24)}`;

/** Finds the target by exact id, then by case-insensitive name, among enabled bots. */
export function resolveTargetBot(
  bots: ReadonlyArray<PersonalBot>,
  target: string,
): PersonalBot | null {
  const enabled = bots.filter((bot) => bot.enabled);
  const byId = enabled.find((bot) => bot.botId === target);
  if (byId !== undefined) return byId;
  const wanted = target.trim().toLowerCase();
  return enabled.find((bot) => bot.name.trim().toLowerCase() === wanted) ?? null;
}

/**
 * Does this message name the bot? Whole-word and case-insensitive, by name or
 * by id, so "ask Planner to draft it" names Planner while "our planners" does
 * not. This is how the owner lifts the cross-team delegation block, so it
 * deliberately does not match a fragment of a longer word.
 */
export function messageNamesBot(
  text: string,
  bot: { readonly botId: string; readonly name: string },
): boolean {
  return [bot.name.trim(), bot.botId.trim()]
    .filter((needle) => needle.length > 0)
    .some((needle) => {
      const escaped = needle.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
      return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "iu").test(text);
    });
}

/**
 * Set only while a running task's turn has ended with background work left:
 * its result is then the replies so far, not the final result.
 */
function waitingSince(task: PersonalTask): string | undefined {
  return task.status === "running" ? task.result?.waitingOnBackgroundSince : undefined;
}

function summarize(task: PersonalTask, names: ReadonlyMap<string, string>): TaskSummary {
  const since = waitingSince(task);
  return {
    taskId: task.taskId,
    rootTaskId: task.rootTaskId,
    parentTaskId: task.parentTaskId,
    botId: task.botId,
    botName: names.get(task.botId) ?? null,
    title: task.title,
    objective: task.objective,
    status: task.status,
    resultSummary:
      task.result === null
        ? null
        : since === undefined
          ? task.result.summary
          : `[Still running, not final: the bot has replied and is waiting on background work since ${since}. Its reply so far:]\n\n${task.result.summary}`,
    ...(since === undefined ? {} : { waitingOnBackgroundSince: since }),
    errorMessage: task.errorMessage,
    createdAt: DateTime.formatIso(task.createdAt),
    completedAt: task.completedAt === null ? null : DateTime.formatIso(task.completedAt),
  };
}

function briefOf(input: DelegateTaskInput): PersonalDelegationBrief {
  const title = input.title ?? input.objective.split("\n")[0]!.trim().slice(0, 80);
  return {
    title: title.length > 0 ? title : "Delegated task",
    objective: input.objective,
    ...(input.context !== undefined ? { context: input.context } : {}),
    ...(input.constraints !== undefined ? { constraints: input.constraints } : {}),
    ...(input.acceptanceCriteria !== undefined
      ? { acceptanceCriteria: input.acceptanceCriteria }
      : {}),
    ...(input.expectedOutput !== undefined ? { expectedOutput: input.expectedOutput } : {}),
  };
}

const make = Effect.gen(function* () {
  const tasks = yield* PersonalTaskService.PersonalTaskService;
  const botRepository = yield* PersonalBotRepository.PersonalBotRepository;
  const secrets = yield* PersonalSecretService.PersonalSecretService;
  const logins = yield* PersonalLoginService.PersonalLoginService;
  const loginRequests = yield* PersonalLoginRequestService.PersonalLoginRequestService;
  const engine = yield* PersonalEngine;
  const browser = yield* PersonalBrowser.PersonalBrowser;
  const groups = yield* PersonalGroupService.PersonalGroupService;
  const leadBots = yield* PersonalLeadBotService.PersonalLeadBotService;
  const projects = yield* PersonalProjectRepository.PersonalProjectRepository;

  const listBots = botRepository
    .listBots()
    .pipe(Effect.mapError(() => toolError("Could not read the bot list; try again.")));

  const botNames = listBots.pipe(
    Effect.map((bots) => new Map(bots.map((bot) => [bot.botId as string, bot.name]))),
  );

  // The capability says the credential belongs to a personal bot's thread;
  // the link lookup says which bot, and re-checks it.
  const callerBot = Effect.fn("BotsToolkit.callerBot")(function* () {
    const scope = yield* McpInvocationContext.requireMcpCapability("bots");
    const link = yield* botRepository
      .getThreadLink({ threadId: McpInvocationContext.requireMcpThread(scope).threadId })
      .pipe(Effect.mapError(() => toolError("Could not look up this thread's bot.")));
    if (Option.isNone(link)) {
      return yield* toolError("This thread does not belong to a personal bot.");
    }
    const bot = yield* botRepository
      .getBotById({ botId: link.value.botId })
      .pipe(Effect.mapError(() => toolError("Could not look up this thread's bot.")));
    return {
      threadId: McpInvocationContext.requireMcpThread(scope).threadId,
      botId: link.value.botId,
      botName: Option.isSome(bot) ? bot.value.name : "Bot",
      team: Option.isSome(bot) ? botTeam(bot.value) : DEFAULT_PERSONAL_BOT_TEAM,
      lead: Option.isSome(bot) && bot.value.lead === true,
    };
  });

  /**
   * "Unless I tell him": crossing teams needs the owner's own most recent
   * message in this thread to name the target. Turn messages the task service
   * writes carry a `personal-task-` id and are not the owner speaking, so a
   * delegation brief that happens to mention a bot cannot authorise reaching
   * it — otherwise one bot could widen its own reach by writing a name.
   */
  const latestOwnerMessage = Effect.fn("BotsToolkit.latestOwnerMessage")(function* (
    threadId: ThreadId,
  ) {
    const latest = yield* engine
      .latestUserMessage({ threadId, excludeIdPrefix: PERSONAL_TASK_MESSAGE_ID_PREFIX })
      .pipe(Effect.mapError(() => toolError("Could not read this chat's messages.")));
    return Option.getOrUndefined(latest);
  });

  const ownerNamedBot = Effect.fn("BotsToolkit.ownerNamedBot")(function* (
    threadId: ThreadId,
    target: PersonalBot,
  ) {
    const latest = yield* latestOwnerMessage(threadId);
    return latest !== undefined && messageNamesBot(latest.text, target);
  });

  /**
   * The bot a caller may hand work to, or look at the chats of. Resolved across
   * both teams on purpose: a bot that exists but is out of reach deserves a
   * better answer than "no such bot". Never the caller itself; a bot on the other
   * team only once the owner's own latest message names it.
   */
  const reachableBot = Effect.fn("BotsToolkit.reachableBot")(function* (
    caller: { readonly threadId: ThreadId; readonly botId: string; readonly team: string },
    ref: string,
    selfMessage: string,
  ) {
    const bots = yield* listBots;
    const target = resolveTargetBot(bots, ref);
    const teamMates = (all: ReadonlyArray<PersonalBot>) =>
      all
        .filter((bot) => bot.enabled && bot.botId !== caller.botId && isBotOnTeam(bot, caller.team))
        .map((bot) => bot.name);
    if (target === null) {
      return yield* toolError(
        `No enabled bot is called '${ref}'. Available: ${teamMates(bots).join(", ") || "none"}.`,
      );
    }
    if (target.botId === caller.botId) {
      return yield* toolError(selfMessage);
    }
    if (!isBotOnTeam(target, caller.team)) {
      const asked = yield* ownerNamedBot(caller.threadId, target);
      if (!asked) {
        return yield* toolError(
          `${target.name} is on the ${personalBotTeamLabel(botTeam(target))}, not yours, so you cannot hand work over. Tell the user what you need from ${target.name} and ask them to request it; once their own latest message names ${target.name}, this works. On your team you can ask: ${teamMates(bots).join(", ") || "nobody"}.`,
        );
      }
    }
    return target;
  });

  /**
   * Whether the turn making a lead-tool call was started by the owner's own
   * message: the newest user-role message in this chat is his (its id is a client
   * id, not one of the server's own `personal-` ids: a task brief or steer, a
   * routine run, a usage-limit continue, a group round, or the answer to a confirm
   * card). Only such a turn may put a confirm card in front of him; a routine or
   * task turn is refused, and so is the turn that carries the answer to an
   * earlier card, so a lead cannot chain requests without him. Unlike the
   * cross-team delegation check this looks at the LATEST message overall, so a
   * routine that fires in a chat where he once spoke does not inherit his turn.
   */
  const ownerTurnFor = Effect.fn("BotsToolkit.ownerTurnFor")(function* (threadId: ThreadId) {
    const latest = yield* engine
      .latestUserMessage({ threadId })
      .pipe(Effect.mapError(() => toolError("Could not read this chat's messages.")));
    return Option.isSome(latest) && isOwnerMessageId(latest.value.id);
  });

  const currentTurnId = Effect.fn("BotsToolkit.currentTurnId")(function* (threadId: ThreadId) {
    const shell = yield* engine
      .getThread(threadId)
      .pipe(Effect.mapError(() => toolError("Could not read this thread.")));
    const turnId = Option.isSome(shell)
      ? (shell.value.session?.activeTurnId ?? shell.value.latestTurn?.turnId ?? null)
      : null;
    if (turnId === null) {
      return yield* toolError("No turn is running in this thread; call this tool during a turn.");
    }
    return turnId;
  });

  const callerTask = Effect.fn("BotsToolkit.callerTask")(function* () {
    const caller = yield* callerBot();
    // A group member thread only ever runs the round's turns. Adopting one as
    // a task would later start a "[Task continuation]" turn on it that no
    // round knows about: its answer never reaches the group, and it can
    // overlap the member's next group turn.
    const group = yield* groups.groupNameForMemberThread(caller.threadId);
    if (Option.isSome(group)) {
      return yield* toolError(
        `You are speaking in the group "${group.value}", and a group turn cannot hand out, stop or park tasks. Answer in the group instead; if the work needs another bot or the user's help, say so there.`,
      );
    }
    const turnId = yield* currentTurnId(caller.threadId);
    const task = yield* tasks
      .resolveCallerTask({ threadId: caller.threadId, botId: caller.botId, turnId })
      .pipe(Effect.mapError(readable));
    return { ...caller, turnId, task };
  });

  /**
   * The caller's open project by name; a non-lead or an unknown name is a tool
   * error that names only this chat's open goals.
   */
  const callerProject = Effect.fn("BotsToolkit.callerProject")(function* (
    caller: { readonly botId: PersonalBotId; readonly threadId: ThreadId; readonly lead: boolean },
    name: string,
  ) {
    if (!caller.lead) return yield* toolError(PROJECTS_LEAD_ONLY);
    const project = yield* projects
      .findOpen({ leadBotId: caller.botId, name })
      .pipe(Effect.mapError(readable));
    if (project !== null) return project;
    const open = yield* projects
      .listOpenForChat({ leadBotId: caller.botId, threadId: caller.threadId })
      .pipe(Effect.mapError(readable));
    return yield* toolError(
      open.length === 0
        ? `No open project is named "${name}", and this chat has none open. Create it with update_project first.`
        : `No open project is named "${name}". Open projects in this chat: ${open.map((project) => project.name).join(", ")}.`,
    );
  });

  const autoGoalLock = yield* Semaphore.make(1);
  /**
   * The goal a lead's delegation joins when it names none and its request has
   * none: the lead's open goal of that name, else a new one (autoGoal.ts). The
   * open one is settled first, so a goal whose work is over (an earlier
   * request's goal whose task failed or was cancelled) closes instead of
   * taking this request's work, which could then never close it.
   */
  const autoGoal = Effect.fn("BotsToolkit.autoGoal")(function* (
    caller: {
      readonly botId: PersonalBotId;
      readonly threadId: ThreadId;
      readonly task: PersonalTask;
    },
    title: string,
  ) {
    const goal = autoGoalOf(title, caller.task.taskId);
    const open = yield* projects
      .findOpen({ leadBotId: caller.botId, name: goal.name })
      .pipe(Effect.mapError(readable));
    if (open !== null) {
      const settled = yield* projects.settle(open.projectId).pipe(Effect.mapError(readable));
      const current = settled ?? open;
      if (current.state.kind === "open") return { project: current, created: false };
    }
    const project = yield* projects
      .update({
        leadBotId: caller.botId,
        threadId: caller.threadId,
        name: goal.name,
        steps: goal.steps,
      })
      .pipe(Effect.mapError(readable));
    return { project, created: true };
  });

  const callerRoot = Effect.fn("BotsToolkit.callerRoot")(function* () {
    const caller = yield* callerBot();
    return yield* tasks.rootTaskIdForThread(caller.threadId).pipe(Effect.mapError(readable));
  });

  const treeOf = (rootTaskId: PersonalTask["rootTaskId"]) =>
    tasks.list({ rootTaskId }).pipe(
      Effect.map((result) => result.tasks),
      Effect.mapError(readable),
    );

  const NOT_IN_TREE = "That task is not in your task tree.";
  const notInTree = () => toolError(NOT_IN_TREE);
  /** Only "not in your tree" falls through to the reopen reach: a storage error stays an error. */
  const isNotInTree = (error: BotsToolError) => error.reason === NOT_IN_TREE;

  /** Unfinished tasks of the caller's team's bots, newest first (team leads). */
  const teamOpenTasks = Effect.fn("BotsToolkit.teamOpenTasks")(function* (team: string) {
    const bots = yield* listBots;
    const teamBotIds = new Set<string>(
      bots.filter((bot) => isBotOnTeam(bot, team)).map((bot) => bot.botId),
    );
    const open = yield* tasks
      .list({ statuses: PERSONAL_TASK_STATUSES_OPEN })
      .pipe(Effect.mapError(readable));
    return open.tasks.filter((task) => teamBotIds.has(task.botId));
  });

  /**
   * The task a caller may read or act on, with the tasks its children are
   * read from. Every bot reaches its own request's tree. A team lead also
   * reaches any unfinished task of a bot on its own team, whatever request
   * or routine started it; never another team's. Anything else reads as
   * absent, so an id from elsewhere is not a lever.
   */
  const reachableTask = Effect.fn("BotsToolkit.reachableTask")(function* (
    caller: { readonly threadId: ThreadId; readonly team: string; readonly lead: boolean },
    taskId: PersonalTask["taskId"],
  ) {
    const root = yield* tasks.rootTaskIdForThread(caller.threadId).pipe(Effect.mapError(readable));
    const tree = Option.isSome(root) ? yield* treeOf(root.value) : [];
    const inTree = tree.find((entry) => entry.taskId === taskId);
    if (inTree !== undefined) {
      return { task: inTree, tree };
    }
    if (!caller.lead) {
      return yield* notInTree();
    }
    const team = yield* teamOpenTasks(caller.team);
    const task = team.find((entry) => entry.taskId === taskId);
    if (task === undefined) {
      return yield* notInTree();
    }
    return { task, tree: yield* treeOf(task.rootTaskId) };
  });

  /**
   * The tasks update_project was asked to attach: each must be an unfinished
   * task of a bot on the lead's own team, and not already in another open
   * goal. Anything else refuses the whole call before it writes.
   */
  const tasksToAttach = Effect.fn("BotsToolkit.tasksToAttach")(function* (
    caller: { readonly botId: PersonalBotId; readonly team: string },
    name: string,
    taskIds: ReadonlyArray<PersonalTask["taskId"]>,
    close: "done" | "dropped" | undefined,
  ) {
    const ids = [...new Set(taskIds)];
    if (ids.length === 0) return [];
    if (ids.length > 8) return yield* toolError("Attach at most 8 tasks in one call.");
    if (close !== undefined) {
      return yield* toolError("Attach tasks to an open goal: leave out taskIds when you close it.");
    }
    const open = yield* teamOpenTasks(caller.team);
    const attach: Array<PersonalTask> = [];
    for (const taskId of ids) {
      const task = open.find((entry) => entry.taskId === taskId);
      if (task === undefined) {
        const detail = yield* tasks.get({ taskId }).pipe(Effect.option);
        const bot = Option.isSome(detail)
          ? (yield* listBots).find((entry) => entry.botId === detail.value.task.botId)
          : undefined;
        if (Option.isSome(detail) && bot !== undefined && isBotOnTeam(bot, caller.team)) {
          return yield* toolError(
            `Task ${taskId} has already ended (${detail.value.task.status}). Only unfinished tasks join a goal.`,
          );
        }
        return yield* toolError(
          `Task ${taskId} is not an unfinished task of a bot on your team. Find your team's tasks with list_tasks.`,
        );
      }
      const current = task.projectId ?? null;
      if (current !== null) {
        const goal = yield* projects.get(current).pipe(Effect.mapError(readable));
        const sameGoal =
          goal !== null &&
          goal.leadBotId === caller.botId &&
          goal.name.toLowerCase() === name.trim().toLowerCase();
        if (goal !== null && goal.state.kind === "open" && !sameGoal) {
          return yield* toolError(
            goal.leadBotId === caller.botId
              ? `Task ${taskId} is already in your open goal "${goal.name}". Close that goal first, or leave the task there.`
              : `Task ${taskId} is already in another lead's open goal.`,
          );
        }
      }
      attach.push(task);
    }
    return attach;
  });

  /**
   * A finished task steer_task may reopen that {@link reachableTask} does not
   * reach (the request that delegated it is over, so the caller's chat now
   * works in a newer tree). It must have ended within {@link REOPEN_WINDOW_MS}
   * and either have been delegated from the caller's own chat (its parent task
   * ran there), or, for a team lead, belong to a bot on its own team. Anything
   * else reads as absent, like reachableTask.
   */
  const reopenableTask = Effect.fn("BotsToolkit.reopenableTask")(function* (
    caller: { readonly threadId: ThreadId; readonly team: string; readonly lead: boolean },
    taskId: PersonalTask["taskId"],
  ) {
    const detail = yield* tasks.get({ taskId }).pipe(Effect.option);
    if (Option.isNone(detail)) {
      return yield* notInTree();
    }
    const task = detail.value.task;
    const endedAt = task.completedAt ?? task.updatedAt;
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    if (
      !PERSONAL_TASK_TERMINAL_STATUSES.includes(task.status) ||
      nowMs - DateTime.toEpochMillis(endedAt) > REOPEN_WINDOW_MS
    ) {
      return yield* notInTree();
    }
    if (task.parentTaskId !== null) {
      const parent = yield* tasks.get({ taskId: task.parentTaskId }).pipe(Effect.option);
      if (Option.isSome(parent) && parent.value.task.threadId === caller.threadId) {
        return task;
      }
    }
    if (caller.lead) {
      const bot = (yield* listBots).find((entry) => entry.botId === task.botId);
      if (bot !== undefined && isBotOnTeam(bot, caller.team)) {
        return task;
      }
    }
    return yield* notInTree();
  });

  /**
   * The caller for the team-management tools. Whether it is a lead is not
   * decided here (the service reads the flag fresh and decides, on every call);
   * this only says who is asking and refuses a group turn, where the change
   * could not be written in a chat of the lead's own.
   */
  const leadCaller = Effect.fn("BotsToolkit.leadCaller")(function* () {
    const caller = yield* callerBot();
    const group = yield* groups.groupNameForMemberThread(caller.threadId);
    if (Option.isSome(group)) {
      return yield* toolError(
        `You are speaking in the group "${group.value}". Create, edit and remove bots in your own chat with the user, not in a group.`,
      );
    }
    return { botId: caller.botId, threadId: caller.threadId, team: caller.team };
  });

  /** A bot named by id or name, among live bots; a name shared with another team's bot prefers the caller's team. */
  const resolveBotRef = Effect.fn("BotsToolkit.resolveBotRef")(function* (
    ref: string,
    team: string,
  ) {
    const all = yield* listBots;
    const byId = all.find((bot) => bot.botId === ref);
    if (byId !== undefined) return { botId: byId.botId as string, bot: byId };
    const wanted = ref.trim().toLowerCase();
    const named = all.filter((bot) => bot.name.trim().toLowerCase() === wanted);
    const pick = named.find((bot) => isBotOnTeam(bot, team)) ?? named[0];
    return pick === undefined
      ? { botId: ref, bot: undefined }
      : { botId: pick.botId as string, bot: pick };
  });

  /**
   * What a bot runs on while it is off its own model: the web UI shows the same
   * fact as "on fallback until about 14:30" or "DeepSeek peak until 11:00"; a
   * lead needs it to know which model does the work.
   */
  const fallbackEntry = (bot: PersonalBot) => {
    const active = botFallbackActive(bot);
    if (active === null) return {};
    const resetAt = active.resetAt === undefined ? undefined : DateTime.formatIso(active.resetAt);
    const provider = active.fromProvider.trim();
    const peak = active.reason === PERSONAL_FALLBACK_REASON_DEEPSEEK_PEAK;
    const scheduled = active.reason === PERSONAL_FALLBACK_REASON_SCHEDULE;
    const reason = peak || scheduled || provider === "" ? "" : ` (${provider} usage limit)`;
    return {
      fallback: {
        provider: active.modelSelection.instanceId as string,
        model: active.modelSelection.model,
        fromProvider: active.fromProvider,
        since: DateTime.formatIso(active.since),
        ...(resetAt === undefined ? {} : { resetAt }),
        ...(peak ? { reason: PERSONAL_FALLBACK_REASON_DEEPSEEK_PEAK } : {}),
        ...(scheduled ? { reason: PERSONAL_FALLBACK_REASON_SCHEDULE } : {}),
        label: `${peak ? "DeepSeek peak" : scheduled ? "scheduled model" : "fallback"}: ${active.modelSelection.model}${
          resetAt === undefined ? "" : ` until ${resetAt}`
        }${reason}`,
      },
    };
  };

  return BotsToolkit.of({
    list_bots: () =>
      Effect.gen(function* () {
        const caller = yield* callerBot();
        const bots = yield* listBots;
        return {
          // Own team only. The other team is not this bot's to reach, and a
          // roster it cannot delegate to would only invite it to try.
          bots: bots
            .filter((bot) => bot.enabled && isBotOnTeam(bot, caller.team))
            .map((bot) => ({
              botId: bot.botId,
              name: bot.name,
              description: bot.description,
              provider: bot.modelSelection.instanceId,
              model: bot.modelSelection.model,
              isYou: bot.botId === caller.botId,
              ...fallbackEntry(bot),
            })),
        };
      }),
    list_bot_chats: (input) =>
      Effect.gen(function* () {
        const caller = yield* callerBot();
        const target = yield* reachableBot(
          caller,
          input.bot,
          "You cannot list your own chats this way: they are yours already.",
        );
        const limit = input.limit ?? LIST_BOT_CHATS_DEFAULT_LIMIT;
        const chats = yield* botRepository
          .listDirectChats({ botId: target.botId, limit })
          .pipe(Effect.mapError(() => toolError("Could not read that bot's chats; try again.")));
        const entries = yield* Effect.forEach(chats, (chat) =>
          engine.getThread(chat.threadId).pipe(
            Effect.map((shell) => (Option.isSome(shell) ? shell.value.session : null)),
            Effect.orElseSucceed(() => null),
            Effect.map((session) => ({
              chatId: chat.threadId as string,
              title: chat.title,
              lastActivityAt: chat.activityAt,
              archived: chat.archived,
              busy: sessionIsBusy(session),
            })),
          ),
        );
        return {
          botId: target.botId as string,
          botName: target.name,
          chats: entries,
          note:
            entries.length === 0
              ? `${target.name} has no direct chat with the user to continue. Delegate without continueChatId.`
              : LIST_BOT_CHATS_NOTE,
        };
      }),
    delegate_task: (input) =>
      Effect.gen(function* () {
        const caller = yield* callerTask();
        const target = yield* reachableBot(
          caller,
          input.targetBot,
          "You cannot delegate a task to yourself.",
        );
        const continueThreadId =
          input.continueChatId === undefined ? undefined : ThreadId.make(input.continueChatId);
        const named =
          input.project === undefined ? undefined : yield* callerProject(caller, input.project);
        const brief = briefOf(input);
        const handOut = (projectId: PersonalProjectId | undefined) =>
          tasks
            .delegate({
              parentTaskId: caller.task.taskId,
              targetBotId: target.botId,
              brief,
              idempotencyKey: delegationIdempotencyKey(
                caller.turnId,
                target.botId,
                input.objective,
                input.continueChatId,
              ),
              ...(continueThreadId === undefined ? {} : { continueThreadId }),
              ...(projectId === undefined ? {} : { projectId }),
            })
            .pipe(Effect.mapError(readable));
        const child =
          named !== undefined || !caller.lead || (caller.task.projectId ?? null) !== null
            ? yield* handOut(named?.projectId)
            : // One at a time, so delegations made side by side in one turn share one goal.
              yield* autoGoalLock.withPermits(1)(
                Effect.gen(function* () {
                  const current = yield* tasks.get({ taskId: caller.task.taskId }).pipe(
                    Effect.map((detail) => detail.task.projectId ?? null),
                    Effect.orElseSucceed(() => null),
                  );
                  // An earlier delegation of this request made its goal: the child inherits it.
                  if (current !== null) return yield* handOut(undefined);
                  const auto = yield* autoGoal(caller, brief.title);
                  return yield* handOut(auto.project.projectId).pipe(
                    // A goal made for a delegation that never happened is dropped again.
                    Effect.tapError(() =>
                      auto.created
                        ? projects
                            .update({
                              leadBotId: caller.botId,
                              threadId: caller.threadId,
                              name: auto.project.name,
                              close: "dropped",
                            })
                            .pipe(Effect.ignore)
                        : Effect.void,
                    ),
                  );
                }),
              );
        return {
          childTaskId: child.taskId,
          targetBotId: target.botId,
          status: child.status,
          note: continueThreadId === undefined ? DELEGATE_NOTE : DELEGATE_CONTINUE_NOTE,
        };
      }),
    get_task: (input) =>
      Effect.gen(function* () {
        const caller = yield* callerBot();
        // Same reach as steer_task, read-only: a lead can read a finished task's record
        // before it steers the task back to life.
        const { task, tree } = yield* reachableTask(caller, input.taskId).pipe(
          Effect.catchIf(isNotInTree, () =>
            reopenableTask(caller, input.taskId).pipe(
              Effect.flatMap((reopenable) =>
                treeOf(reopenable.rootTaskId).pipe(
                  Effect.map((reopenableTree) => ({ task: reopenable, tree: reopenableTree })),
                ),
              ),
            ),
          ),
        );
        const names = yield* botNames;
        const steers = yield* tasks.steers({ taskId: task.taskId }).pipe(Effect.mapError(readable));
        const workRecord = yield* tasks
          .workRecord({ taskId: task.taskId })
          .pipe(Effect.orElseSucceed(() => null));
        return {
          task: summarize(task, names),
          workRecord,
          children: tree
            .filter((entry) => entry.parentTaskId === task.taskId)
            .map((entry) => summarize(entry, names)),
          steers: steers.map((steer) => ({
            text: steer.text,
            sentAt: DateTime.formatIso(steer.createdAt),
            delivered: steer.deliveredAt !== null,
          })),
        };
      }),
    update_work_record: (input) =>
      Effect.gen(function* () {
        const caller = yield* callerBot();
        const task = yield* tasks
          .taskForThread({ threadId: caller.threadId })
          .pipe(Effect.mapError(readable));
        if (Option.isNone(task)) {
          return yield* toolError(
            "This chat is not running a task, so there is no work record to update. Work records belong to a delegated task, a routine run or a reopened task.",
          );
        }
        const record = yield* tasks
          .updateWorkRecord({
            taskId: task.value.taskId,
            patch: {
              ...(input.done === undefined ? {} : { done: input.done }),
              ...(input.decisions === undefined ? {} : { decisions: input.decisions }),
              ...(input.evidence === undefined ? {} : { evidence: input.evidence }),
              ...(input.outstanding === undefined ? {} : { outstanding: input.outstanding }),
              ...(input.nextStep === undefined ? {} : { nextStep: input.nextStep }),
            },
          })
          .pipe(Effect.mapError(readable));
        return { record: renderWorkRecord(record) };
      }),
    update_project: (input) =>
      Effect.gen(function* () {
        const caller = yield* callerBot();
        if (!caller.lead) return yield* toolError(PROJECTS_LEAD_ONLY);
        const attach = yield* tasksToAttach(caller, input.name, input.taskIds ?? [], input.close);
        const running = yield* tasks
          .taskForThread({ threadId: caller.threadId })
          .pipe(Effect.orElseSucceed(() => Option.none()));
        const project = yield* projects
          .update({
            leadBotId: caller.botId,
            threadId: caller.threadId,
            name: input.name,
            exceptTaskId: Option.isSome(running) ? running.value.taskId : null,
            ...(input.steps === undefined
              ? {}
              : {
                  steps: input.steps.map((step) => ({
                    label: step.label,
                    state: step.state,
                    ...(step.waitsOnYou === true ? { waitsOnOwner: true } : {}),
                  })),
                }),
            ...(input.minutesLeft === undefined ? {} : { minutesLeft: input.minutesLeft }),
            ...(input.why === undefined ? {} : { why: input.why }),
            ...(input.close === undefined ? {} : { close: input.close }),
          })
          .pipe(Effect.mapError(readable));
        if (project.state.kind === "open") {
          if (Option.isSome(running)) {
            yield* tasks
              .linkProject({ taskId: running.value.taskId, projectId: project.projectId })
              .pipe(Effect.ignore);
          }
          // Named tasks were checked above: unfinished, on the lead's team, in no open goal.
          for (const task of attach) {
            yield* tasks
              .linkProject({
                taskId: task.taskId,
                projectId: project.projectId,
                replaceClosed: true,
              })
              .pipe(Effect.mapError(readable));
          }
        }
        // This chat's open goals only; goals kept in the lead's other chats are not listed.
        const open = yield* projects
          .listOpenForChat({ leadBotId: caller.botId, threadId: caller.threadId })
          .pipe(Effect.mapError(readable));
        return {
          project: projectLine(project, DateTime.toEpochMillis(yield* DateTime.now)),
          openProjects: open.map((entry) => entry.name),
        };
      }),
    notify_user: (input) =>
      Effect.gen(function* () {
        const caller = yield* callerBot();
        const task = yield* tasks
          .taskForThread({ threadId: caller.threadId })
          .pipe(Effect.mapError(readable));
        if (Option.isNone(task)) {
          return yield* toolError(NOTIFY_USER_NO_TASK);
        }
        const message = input.notify ? cleanNotifyMessage(input.message) : null;
        const state = yield* tasks
          .recordNotifyDecision({ taskId: task.value.taskId, notify: input.notify, message })
          .pipe(Effect.mapError(readable));
        return { recorded: true, note: notifyUserNote(state.mode, input.notify) };
      }),
    read_chat_history: (input) =>
      Effect.gen(function* () {
        const caller = yield* callerBot();
        return yield* tasks
          .chatHistory({
            threadId: caller.threadId,
            query: input.query,
            beforeMessageId: input.beforeMessageId,
            limit: input.limit ?? 10,
          })
          .pipe(Effect.mapError(readable));
      }),
    list_tasks: (input) =>
      Effect.gen(function* () {
        const caller = yield* callerBot();
        const root = yield* callerRoot();
        const tree = Option.isSome(root) ? yield* treeOf(root.value) : [];
        const inTree = new Set<string>(tree.map((task) => task.taskId));
        const team = caller.lead ? yield* teamOpenTasks(caller.team) : [];
        const names = yield* botNames;
        const wanted = (task: PersonalTask) =>
          input.status === undefined || task.status === input.status;
        return {
          rootTaskId: Option.getOrNull(root),
          tasks: tree.filter(wanted).map((task) => summarize(task, names)),
          teamTasks: team
            .filter((task) => !inTree.has(task.taskId) && wanted(task))
            .map((task) => summarize(task, names)),
        };
      }),
    stop_task: (input) =>
      Effect.gen(function* () {
        const caller = yield* callerTask();
        // Scoped exactly like get_task: a task id guessed from elsewhere reads
        // as absent rather than as a lever.
        const { task: target } = yield* reachableTask(caller, input.taskId);
        if (target.taskId === caller.task.taskId) {
          return yield* toolError("You cannot stop your own task; finish your turn instead.");
        }
        const stopped = yield* tasks
          .cancel({ taskId: target.taskId })
          .pipe(Effect.mapError(readable));
        if (input.redirectObjective === undefined) {
          return { taskId: stopped.taskId, status: stopped.status, redirectedTaskId: null };
        }
        // Redirecting in the same call is what keeps a stopped task from
        // becoming a dropped one: the bot that lost its objective gets the new
        // one before this tool returns.
        const replacement = yield* tasks
          .delegate({
            parentTaskId: caller.task.taskId,
            targetBotId: target.botId,
            brief: briefOf({ targetBot: target.botId, objective: input.redirectObjective }),
            idempotencyKey: delegationIdempotencyKey(
              caller.turnId,
              target.botId,
              input.redirectObjective,
            ),
          })
          .pipe(Effect.mapError(readable));
        return {
          taskId: stopped.taskId,
          status: stopped.status,
          redirectedTaskId: replacement.taskId,
        };
      }),
    steer_task: (input) =>
      Effect.gen(function* () {
        const caller = yield* callerTask();
        const target = yield* reachableTask(caller, input.taskId).pipe(
          Effect.map((reached) => reached.task),
          Effect.catchIf(isNotInTree, () => reopenableTask(caller, input.taskId)),
        );
        if (target.taskId === caller.task.taskId) {
          return yield* toolError("That is your own task; just carry on with the change yourself.");
        }
        const steered = yield* tasks
          .steer({
            taskId: target.taskId,
            fromName: caller.botName,
            message: input.message,
            fromThreadId: caller.threadId,
          })
          .pipe(Effect.mapError(readable));
        return {
          taskId: steered.task.taskId,
          outcome: steered.outcome,
          status: steered.task.status,
          note:
            steered.outcome === "steered"
              ? STEERED_NOTE
              : steered.outcome === "reopened"
                ? STEER_REOPENED_NOTE
                : STEER_QUEUED_NOTE,
        };
      }),
    request_secret: (input) =>
      Effect.gen(function* () {
        const caller = yield* callerTask();
        const result = yield* secrets
          .request({
            task: caller.task,
            threadId: caller.threadId,
            botId: caller.botId,
            name: input.name,
            label: input.label,
            purpose: input.purpose,
            ...(input.origins === undefined ? {} : { origins: input.origins }),
          })
          .pipe(Effect.mapError(readable));
        if (isServerOnlySecretName(input.name)) {
          return {
            requestId: result.request.requestId,
            name: input.name,
            envVar: "",
            status: result.status,
            note: serverOnlySecretNote(input.name),
          };
        }
        const envVar = personalSecretEnvVar(input.name);
        const brokered = result.status === "fulfilled" && result.request.mode === "brokered";
        return {
          requestId: result.request.requestId,
          name: input.name,
          envVar,
          status: result.status,
          ...(result.status === "fulfilled" ? { mode: result.request.mode ?? "env" } : {}),
          ...(brokered ? { origins: [...(result.request.origins ?? [])] } : {}),
          note:
            result.status === "fulfilled"
              ? brokered
                ? `${input.name} is already saved and brokered: call secret_request with ${personalSecretPlaceholder(input.name)} where its value goes. It only works for ${(result.request.origins ?? []).join(", ")}. You never see the value.`
                : `${input.name} is already stored. It is ${envVar} in sessions started after it was saved; do not print it.`
              : REQUEST_SECRET_NOTE,
        };
      }),
    use_login: (input) =>
      Effect.gen(function* () {
        const caller = yield* callerBot();
        return yield* logins
          .use({
            threadId: caller.threadId,
            labelOrOrigin: input.login,
          })
          .pipe(Effect.mapError(readable));
      }),
    request_login: (input) =>
      Effect.gen(function* () {
        const caller = yield* callerTask();
        const row = yield* loginRequests
          .request({
            taskId: caller.task.taskId,
            threadId: caller.threadId,
            botId: caller.botId,
            ...input,
          })
          .pipe(Effect.mapError(readable));
        return {
          requestId: row.requestId,
          status: "pending" as const,
          note: "The login card is in this chat. End your turn; the result arrives without credentials. Never ask for passwords in chat.",
        };
      }),
    request_browser_help: (input) =>
      Effect.gen(function* () {
        const caller = yield* callerTask();
        const request = yield* browser
          .requestHelp({
            threadId: caller.threadId,
            botId: caller.botId,
            botName: caller.botName,
            taskId: caller.task.taskId,
            reason: shortenBrowserHelpReason(input.reason),
            ...(input.kind === undefined ? {} : { kind: input.kind }),
            ...(input.origin === undefined ? {} : { origin: input.origin }),
          })
          .pipe(Effect.mapError(readable));
        return {
          requested: true as const,
          note: request.surface === "desktop" ? DESKTOP_HELP_NOTE : BROWSER_HELP_NOTE,
        };
      }),
    // Which thread opened the browser does not gate this: the browser is
    // shared, and a bot the user asked to close it should be able to. A human
    // at the controls does, because closing under them would yank the page
    // they are reading. That check is the browser service's, taken inside the
    // same lease lock as the teardown; the read below only turns the common
    // case into a better sentence than the lease's own.
    call_vote: (input) =>
      Effect.gen(function* () {
        // callerBot(), not callerTask(): a group turn is not a task turn, and
        // resolving a task here would refuse the call for the wrong reason.
        const caller = yield* callerBot();
        const opened = yield* groups
          .callVote({
            threadId: caller.threadId,
            question: input.question,
            options: input.options,
          })
          .pipe(Effect.mapError(readable));
        return {
          voteId: opened.vote.voteId,
          options: opened.vote.options,
          voters: opened.voterNames,
          note: CALL_VOTE_NOTE,
        };
      }),
    cast_vote: (input) =>
      Effect.gen(function* () {
        const caller = yield* callerBot();
        const vote = yield* groups
          .castVote({
            threadId: caller.threadId,
            voteId: input.voteId,
            option: input.option,
            reason: input.reason,
          })
          .pipe(Effect.mapError(readable));
        return {
          voteId: vote.voteId,
          option:
            vote.ballots.find((ballot) => ballot.botId === caller.botId)?.option ?? input.option,
          status: vote.status,
          ballotsCast: vote.ballots.length,
          note: vote.status === "open" ? CAST_VOTE_OPEN_NOTE : CAST_VOTE_DECIDED_NOTE,
        };
      }),
    create_bot: (input) =>
      Effect.gen(function* () {
        const caller = yield* leadCaller();
        const { pendingChangeId: _pending, ...result } = yield* leadBots
          .create(caller, input)
          .pipe(Effect.mapError(readable));
        return {
          ...result,
          pending: false,
          note: "Created and posted in your chat. It is on your team now, so list_bots shows it and you can delegate to it. The user has been notified.",
        };
      }),
    update_bot: (input) =>
      Effect.gen(function* () {
        const caller = yield* leadCaller();
        const { bot, ...fields } = input;
        const target = yield* resolveBotRef(bot, caller.team);
        const ownerTurn = yield* ownerTurnFor(caller.threadId);
        const { pendingChangeId, ...result } = yield* leadBots
          .update({ ...caller, ownerTurn }, target.botId, fields)
          .pipe(Effect.mapError(readable));
        return {
          ...result,
          pending: pendingChangeId !== undefined,
          note:
            pendingChangeId !== undefined
              ? PENDING_CONFIRM_NOTE
              : result.changed.length === 0
                ? "Nothing needed changing."
                : "Changed and posted in your chat. The user has been notified.",
        };
      }),
    remove_bot: (input) =>
      Effect.gen(function* () {
        const caller = yield* leadCaller();
        const target = yield* resolveBotRef(input.bot, caller.team);
        const ownerTurn = yield* ownerTurnFor(caller.threadId);
        const { pendingChangeId, ...result } = yield* leadBots
          .remove({ ...caller, ownerTurn }, target.botId, input.reason)
          .pipe(Effect.mapError(readable));
        return {
          ...result,
          pending: pendingChangeId !== undefined,
          note:
            pendingChangeId !== undefined
              ? PENDING_CONFIRM_NOTE
              : "Removed (soft delete): its chats are kept and the user can restore it. Posted in your chat; the user has been notified.",
        };
      }),
    close_browser: () =>
      Effect.gen(function* () {
        const caller = yield* callerBot();
        const before = yield* browser.status(MCP_SESSION_ID);
        if (before.controller._tag === "Human") {
          return yield* toolError(
            "The user is using the browser right now. Leave it open; they will close it or hand control back.",
          );
        }
        const wasRunning = before.state !== "offline";
        yield* browser
          .closeBrowser({
            sessionId: MCP_SESSION_ID,
            byThreadId: caller.threadId,
          })
          .pipe(
            // A takeover that landed after the read above is refused by the
            // service, and the bot is told the browser is still open.
            Effect.mapError((error) =>
              toolError(
                `The browser was not closed: ${error.message} Leave it open; the user will close it or hand control back.`,
              ),
            ),
          );
        return {
          closed: wasRunning,
          note: wasRunning
            ? "The browser is closed. It starts again on your next browser tool call."
            : "The browser was already closed.",
        };
      }),
  });
});

export const BotsToolkitHandlersLive = BotsToolkit.toLayer(make);
