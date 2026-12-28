import * as NodeCrypto from "node:crypto";

import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import { explainSystemFailure } from "@t3tools/shared/systemFailure";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { readOnly } from "@t3tools/shared/nodeSqliteClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import {
  botNotificationsMutedUntil,
  hidesBotPreviews,
  PERSONAL_PUSH_DEFAULT_PREFERENCES,
  PersonalPushError,
  PersonalPushPreferences,
  PersonalPushPayload,
  PersonalPushSubscriptionId,
  type BotAvatarShape,
  type MessageId,
  type PersonalBotId,
  type PersonalPushFcmRegisterInput,
  type PersonalPushFcmRegisterResult,
  type PhonePushKind,
  PHONE_PUSH_DATA_VERSION,
  type PersonalBot,
  type PersonalPushDevice,
  type PersonalPushInAppNotification,
  type PersonalPushSettings,
  type PersonalPushSubscribeInput,
  type PersonalGroupRound,
  type PersonalGroupRoundStatus,
  type PersonalProject,
  type PersonalTask,
  ThreadId,
} from "@t3tools/contracts";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as PersonalEngine from "../engine/PersonalEngine.ts";
import { forkParked } from "../../serverActivation.ts";
import { updatesQuietHoursVerdict } from "../claudeCodeReview/quietHours.ts";
import * as PersonalBotRepository from "../PersonalBotRepository.ts";
import * as PersonalGroupService from "../groups/PersonalGroupService.ts";
import { isOwnerMessageId } from "../memory/memoryProvenancePolicy.ts";
import { isSentMessageId, sentMessageId } from "../sentMessages.ts";
import * as PersonalTaskService from "../tasks/PersonalTaskService.ts";
import {
  base64UrlDecode,
  base64UrlEncode,
  buildWebPushRequest,
  generateVapidKeyPair,
  isAllowedPushEndpoint,
  vapidKeyPairFromJwk,
  type VapidKeyPair,
  type WebPushRequest,
} from "./webPushCrypto.ts";
import { systemHealthPushText, type SystemHealthCheck } from "../health/systemHealthPolicy.ts";
import { TASK_CHAT_VIEWED_WRITE_INTERVAL_MS } from "../taskChatAutoArchivePolicy.ts";
import {
  approvalDetail,
  chatNeedsInputBody,
  type ChatNeedsInputKind,
  chatNeedsInputTitle,
  firstQuestionText,
} from "./chatNeedsInput.ts";
import * as FcmSender from "./fcmSender.ts";
import { makeFcmTokenStore } from "./fcmTokens.ts";
import {
  followSessionSuccessor,
  liveSessionIds,
  purgeDeadPushRecipients,
} from "./pushRecipients.ts";
import { taskNotifyVerdict, type TaskNotifyState } from "./notifyDecision.ts";
import { ForegroundPresence, ViewingPresence } from "./viewingPresence.ts";
import { withStallJob } from "../../observability/stallJobs.ts";

/**
 * How long a page in front has to acknowledge an in-app notification before
 * it goes out as web push after all (a phone that locked without a
 * visibility event, or a socket that died quietly).
 */
export const IN_APP_ACK_TIMEOUT_MS = 5_000;
/** In-app ids remembered so a replayed event does not show a second banner. */
const IN_APP_RECENT_IDS = 200;
const IN_APP_PREVIEW_CHARS = 140;
/** The phone fetches its reply text from this server over its own session; it never rides in the push. */
const PHONE_PREVIEW_CHARS = 500;

/** One line of a reply for a notification: markdown marks and runs of space folded away. */
export function replyPreview(text: string, maxChars: number): string | undefined {
  const line = text
    .replace(/```[\s\S]*?(```|$)/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*`~]+/g, "")
    .replace(/[#>|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (line.length === 0) return undefined;
  return line.length > maxChars ? `${line.slice(0, maxChars - 1)}…` : line;
}

export const PERSONAL_PUSH_VAPID_SECRET = "personal-push-vapid";
const PREFERENCES_META_KEY = "pushPreferences";
/** Attempts per message; the delays between them. */
export const PERSONAL_PUSH_MAX_ATTEMPTS = 5;
export const PERSONAL_PUSH_BACKOFF_SECONDS = [30, 120, 600, 1_800] as const;
const MESSAGE_TTL_SECONDS = 24 * 60 * 60;
const PENDING_EXPIRY_HOURS = 24;
const RETENTION_DAYS = 7;
const SWEEP_INTERVAL = "30 seconds";
const BATCH_SIZE = 50;
const VAPID_SUBJECT =
  process.env.T3_PERSONAL_PUSH_SUBJECT?.trim() || "mailto:personal-bots@example.com";

export class PersonalPushSendError extends Schema.TaggedError<PersonalPushSendError>()(
  "PersonalPushSendError",
  { reason: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return this.reason;
  }
}

const sendError = (cause: unknown) =>
  new PersonalPushSendError({
    reason: cause instanceof Error ? cause.message : String(cause),
    cause,
  });

/** Sends one encrypted push request; returns the push service's HTTP status. */
export class PersonalPushTransport extends Context.Service<
  PersonalPushTransport,
  {
    readonly send: (
      request: WebPushRequest,
    ) => Effect.Effect<{ readonly status: number }, PersonalPushSendError>;
  }
>()("t3/personal/push/PersonalPushService/PersonalPushTransport") {}

export const transportLive = Layer.succeed(PersonalPushTransport, {
  send: (request) =>
    Effect.tryPromise({
      try: async () => {
        // oxlint-disable-next-line effecttsgo/global-fetch-in-effect -- one binary POST to an allowlisted push service; no redirects, bounded timeout.
        const response = await fetch(request.url, {
          method: "POST",
          headers: request.headers,
          body: request.body,
          signal: AbortSignal.timeout(15_000),
          redirect: "error",
        });
        await response.body?.cancel();
        return { status: response.status };
      },
      catch: sendError,
    }),
});

export type PersonalPushEventKind =
  | "task_completed"
  | "task_needs_input"
  | "task_failed"
  | "routine_result"
  | "chat_reply"
  | "chat_needs_input";

const PREFERENCE_FOR: Record<PersonalPushEventKind, keyof PersonalPushPreferences> = {
  task_completed: "taskCompleted",
  task_needs_input: "taskNeedsInput",
  task_failed: "taskFailed",
  routine_result: "routineResult",
  chat_reply: "chatReply",
  // A plain chat waiting on the user rides the same switch as a task waiting on
  // the user: it is the same decision ("tell me when a bot needs me").
  chat_needs_input: "taskNeedsInput",
};

/**
 * Which notification (if any) a task transition earns. Completion and
 * failure notify for top-level tasks only (delegated children report to
 * their parent); anything waiting on the user always notifies.
 */
export function pushEventForTask(task: PersonalTask): PersonalPushEventKind | null {
  switch (task.status) {
    case "waiting_for_user":
    case "waiting_for_browser":
      return "task_needs_input";
    case "completed":
      if (task.parentTaskId !== null) return null;
      return task.source === "routine" ? "routine_result" : "task_completed";
    case "failed":
      return task.parentTaskId === null ? "task_failed" : null;
    default:
      return null;
  }
}

/** What a phone push opens: the kind, and the chat (and request) it is about. */
export interface PhoneTarget {
  readonly kind: PhonePushKind;
  readonly botId: string;
  readonly threadId: string;
  readonly requestId: string | null;
  /** What the phone shows in place of the payload's body: a reply's own text. */
  readonly text?: string | undefined;
}

const phoneKindForTask = (kind: PersonalPushEventKind): PhonePushKind =>
  kind === "task_failed" ? "failure" : kind === "chat_reply" ? "chat-reply" : "task";

/**
 * Who a notification is from: the bot's name, and its avatar when the bot is
 * known. `avatar` is deliberately a required field that can be null rather than
 * an optional one - a caller that could not resolve the bot has to say so, so a
 * test fixture cannot quietly carry an avatar that production would omit.
 */
export interface PushBotIdentity {
  readonly name: string;
  readonly avatar: { readonly shape: BotAvatarShape; readonly color: string } | null;
}

/** The two payload fields the service worker draws the icon from, or nothing. */
const avatarFields = (
  bot: PushBotIdentity,
): Pick<PersonalPushPayload, "avatarShape" | "avatarColor"> =>
  bot.avatar === null ? {} : { avatarShape: bot.avatar.shape, avatarColor: bot.avatar.color };

/**
 * Whether the bot a notification speaks for has muted it right now: muted with
 * a time still ahead (timed, or the far-future "until I turn it back on").
 * A mute that has run out is on, and a bot that is gone cannot be muted.
 */
export function isBotNotificationMuted(bot: Option.Option<PersonalBot>, nowMs: number): boolean {
  return Option.isSome(bot) && botNotificationsMutedUntil(bot.value, nowMs) !== null;
}

/**
 * What a notification says instead of its text when the bot's owner hid its
 * previews: only who it is from (the title) and where to tap, never a line of
 * what the bot wrote. Applies to every body that can carry bot text: the
 * notify_user line, a task title, a failure reason, a team change line.
 */
export const HIDDEN_PREVIEW_PUSH_BODY = "Open to read it.";

/** The bot's owner turned on "Hide message previews". A bot that is gone hides nothing. */
export const botHidesPreviews = (bot: Option.Option<PersonalBot>): boolean =>
  Option.isSome(bot) && hidesBotPreviews(bot.value);

/** The bot as the notification names it when the row has gone. */
const UNKNOWN_BOT: PushBotIdentity = { name: "Your bot", avatar: null };

const botIdentity = (bot: Option.Option<PersonalBot>): PushBotIdentity =>
  Option.isSome(bot)
    ? {
        name: bot.value.name,
        avatar: { shape: bot.value.avatarShape, color: bot.value.avatarColor },
      }
    : UNKNOWN_BOT;

/**
 * Minimal payload: bot name, task title, deep link. Never the reply text; the
 * one exception is `body`, the short line the bot itself chose with
 * notify_user (already cleaned and capped, see notifyDecision.ts).
 */
export function pushPayloadForTask(
  kind: PersonalPushEventKind,
  task: PersonalTask,
  bot: PushBotIdentity,
  body?: string,
): PersonalPushPayload {
  const botName = bot.name;
  const title =
    kind === "task_needs_input"
      ? task.status === "waiting_for_browser"
        ? `${botName} needs your help in the browser`
        : `${botName} needs you`
      : kind === "task_failed"
        ? `${botName} hit a problem`
        : `${botName} finished`;
  const shownBody =
    body ?? (task.title.length > 120 ? `${task.title.slice(0, 117)}...` : task.title);
  // Take control lives in the bot's chat, so browser help opens the chat.
  const url =
    task.status === "waiting_for_browser" && task.threadId !== null
      ? `/bots/${encodeURIComponent(task.botId)}/${encodeURIComponent(task.threadId)}`
      : `/tasks/${task.taskId}`;
  return { title, body: shownBody, url, tag: `task-${task.taskId}`, ...avatarFields(bot) };
}

/**
 * A bot finished its turn in a chat. The reply itself never travels: the
 * notification says who spoke and links to the chat. One tag per thread, so a
 * second reply in the same chat replaces the first on the lock screen instead
 * of stacking.
 */
/** The deep link of a bot's chat. */
export const chatPath = (botId: string, threadId: string): string =>
  `/bots/${encodeURIComponent(botId)}/${encodeURIComponent(threadId)}`;

/**
 * The deep link of a chat opened at one of its request cards: the chat route
 * reads `?request=<id>` and lands the transcript on that card (D13). A chat
 * opened without it lands on its own newest open request instead, so every
 * caller that knows the request's id - the in-app notice and the push built
 * from the same payload - names it. `approval.requested` ids are the
 * provider's; a sign-in and a secret use their own row's `request_id`. Both
 * are the ids the transcript's card is keyed by, so an unknown one is simply
 * a landing the chat cannot find and falls back from.
 */
export const chatRequestPath = (
  botId: string,
  threadId: string,
  requestId: string | null | undefined,
): string => {
  const base = chatPath(botId, threadId);
  return requestId === null || requestId === undefined || requestId.length === 0
    ? base
    : `${base}?request=${encodeURIComponent(requestId)}`;
};

export function chatReplyPushPayload(input: {
  readonly botId: string;
  readonly bot: PushBotIdentity;
  readonly threadId: string;
}): PersonalPushPayload {
  return {
    title: `${input.bot.name} replied`,
    body: "Open the chat to read it.",
    url: `/bots/${encodeURIComponent(input.botId)}/${encodeURIComponent(input.threadId)}`,
    tag: `chat-${input.threadId}`,
    ...avatarFields(input.bot),
  };
}

/**
 * A plain bot chat parked on the user: a question, a tool approval, a sign-in
 * or a secret. The title names the bot and the chat ("Juno · Weekend in
 * Lisbon"), the body says what is needed, and the tap opens the chat - the
 * request card is in it. One tag per chat, like a reply, so a newer
 * notification replaces the older instead of stacking.
 */
export function chatNeedsInputPushPayload(input: {
  readonly kind: ChatNeedsInputKind;
  readonly botId: string;
  readonly bot: PushBotIdentity;
  readonly threadId: string;
  readonly chatTitle: string;
  readonly detail: string;
  /** The request the chat is parked on, so the tap lands on its own card. */
  readonly requestId?: string | null;
}): PersonalPushPayload {
  return {
    title: chatNeedsInputTitle(input.bot.name, input.chatTitle),
    body: chatNeedsInputBody(input.kind, input.detail),
    url: chatRequestPath(input.botId, input.threadId, input.requestId),
    tag: `chat-${input.threadId}`,
    ...avatarFields(input.bot),
  };
}

/**
 * How long a chat turn's failure must stand before it notifies. The server's
 * own retry of a transient failure marks the session a moment after the
 * failure lands; a failure it is already retrying is not news.
 */
export const CHAT_FAILURE_SETTLE_MS = 5_000;
const CHAT_FAILURE_REASON_MAX = 140;

/**
 * A failure as one short line for a lock screen: a failure of the laptop
 * itself in plain words with the next step, or else the first line, no stack
 * frames, nothing that looks like a key or token, capped.
 */
export function shortFailureReason(raw: string | null | undefined): string {
  const system = explainSystemFailure(raw);
  if (system !== null) return system.message;
  const firstLine =
    (raw ?? "")
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? "";
  const cleaned = firstLine
    .replace(/\s+at\s+\S*\(?file:\/\/.*$/i, "")
    .replace(/\b(?:sk|pk|rk|ghp|gho|xox[abp])[-_][A-Za-z0-9_-]{6,}/g, "[hidden]")
    .replace(/\bBearer\s+\S+/gi, "Bearer [hidden]")
    .trim();
  if (cleaned.length === 0) return "Open the chat to see what happened.";
  return cleaned.length > CHAT_FAILURE_REASON_MAX
    ? `${cleaned.slice(0, CHAT_FAILURE_REASON_MAX - 1)}…`
    : cleaned;
}

/** A bot's chat turn failed and nothing is retrying it: the owner has to act. */
export function chatFailurePushPayload(input: {
  readonly botId: string;
  readonly bot: PushBotIdentity;
  readonly threadId: string;
  readonly reason: string | null | undefined;
}): PersonalPushPayload {
  return {
    title: `${input.bot.name} couldn't reply`,
    body: shortFailureReason(input.reason),
    url: chatPath(input.botId, input.threadId),
    // The chat's one lock-screen slot, like its replies.
    tag: `chat-${input.threadId}`,
    ...avatarFields(input.bot),
  };
}

/**
 * The round statuses that end a group's turn, and so earn its one
 * notification. "stopped" is the user's own doing, and "running" /
 * "waiting_provider" are mid-turn.
 */
const GROUP_ROUND_NOTIFY_STATUSES: ReadonlySet<PersonalGroupRoundStatus> = new Set([
  "completed",
  "paused_budget",
  "paused_vote",
  "interrupted",
]);

/**
 * A group finished its turn. Members' own replies never notify (see
 * notifyChatReply): the group buzzes once, when the round ends, and says the
 * verdict is in when there is one. One tag per group, so a later round
 * replaces the earlier notification instead of stacking.
 */
export function groupRoundPushPayload(input: {
  readonly groupId: string;
  readonly groupName: string;
  readonly status: PersonalGroupRoundStatus;
  readonly hasVerdict: boolean;
}): PersonalPushPayload {
  const body =
    input.status === "paused_vote"
      ? "The group needs your vote."
      : input.status === "paused_budget"
        ? "The group paused. Continue to give it more replies."
        : input.status === "interrupted"
          ? "The group's turn stopped early. Open it to see why."
          : input.hasVerdict
            ? "The group verdict is ready."
            : "The group has replied.";
  return {
    title: input.groupName,
    body,
    url: `/bots/groups/${encodeURIComponent(input.groupId)}`,
    tag: `group-${input.groupId}`,
  };
}

/**
 * "Builder may be stuck": a running task has shown no output past the stuck
 * threshold and no delegating lead could hear the alert. The body names the
 * task by title only (hidden previews replace it), and the tag keeps one
 * notification per task on the lock screen however many alerts follow.
 */
export function stuckTaskPushPayload(
  task: Pick<PersonalTask, "taskId" | "title">,
  bot: PushBotIdentity,
  minutes: number,
): PersonalPushPayload {
  const text = PersonalTaskService.stuckPushText({ botName: bot.name, title: task.title, minutes });
  return {
    title: text.title,
    body: text.body,
    url: `/tasks/${task.taskId}`,
    tag: `task-stuck-${task.taskId}`,
    ...avatarFields(bot),
  };
}

/** "Claude Code 2.1.264 is failing for your bots", linking to the Settings provider row. */
export function providerBrokenPushPayload(input: {
  readonly instanceId: string;
  readonly label: string;
  readonly version: string;
}): PersonalPushPayload {
  return {
    title: `${input.label} ${input.version} is failing for your bots`,
    body: "A test message after the update failed. Open Settings to update or check again.",
    url: "/bots/settings",
    tag: `provider-${input.instanceId}`,
  };
}

/**
 * "DeepSeek balance is $0.94", linking to the Settings provider row.
 *
 * The tap lands on Settings rather than the top-up page: the worker and the
 * in-app banner only ever open a same-origin route, and an outside URL is
 * silently replaced with `/bots` (see `sw.js`), so a provider-settings landing
 * is the honest target. The Top up link lives on the card itself.
 */
export function deepSeekBalancePushPayload(input: {
  readonly instanceId: string;
  readonly label: string;
  readonly balance: string;
  readonly empty: boolean;
}): PersonalPushPayload {
  return {
    title: input.empty
      ? `${input.label} balance is empty`
      : `${input.label} balance is ${input.balance}`,
    body: input.empty
      ? `${input.label} bots switch to their fallback model until you top up.`
      : `Top up to keep ${input.label} bots running.`,
    url: "/bots/settings",
    tag: `deepseek-balance-${input.instanceId}`,
  };
}

/**
 * "Laptop problem": a laptop health check that newly failed, in its own plain
 * words with the next step (systemHealthPolicy.ts). Opens the chats list,
 * where the banner says the same and offers a fresh check. One tag, so a
 * second problem replaces the first on the lock screen.
 */
/** "Waiting on you", "<goal>: <step>", opening the goal's chat (or the bots list without one). */
export function goalWaitingPushPayload(
  project: Pick<PersonalProject, "projectId" | "name" | "leadBotId" | "threadId">,
  stepLabel: string,
  bot: PushBotIdentity,
): PersonalPushPayload {
  return {
    title: "Waiting on you",
    body: `${project.name}: ${stepLabel}`.slice(0, 240),
    url: project.threadId === null ? "/bots" : chatPath(project.leadBotId, project.threadId),
    tag: `goal-waiting-${project.projectId}`,
    ...avatarFields(bot),
  };
}

export function systemHealthPushPayload(text: {
  readonly title: string;
  readonly body: string;
}): PersonalPushPayload {
  return { title: text.title, body: text.body.slice(0, 240), url: "/bots", tag: "system-health" };
}

const SubscriptionRow = Schema.Struct({
  subscriptionId: PersonalPushSubscriptionId,
  endpoint: Schema.String,
  deviceLabel: Schema.String,
  createdAt: Schema.DateTimeUtcFromString,
  lastSuccessAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  lastFailureAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  lastError: Schema.NullOr(Schema.String),
});
const decodeSubscriptionRow = Schema.decodeUnknownEffect(SubscriptionRow);
/**
 * Preferences are read leniently and merged over the defaults: a blob stored
 * before a new event kind existed must keep the toggles it does carry rather
 * than resetting every one of them to the default.
 */
const StoredPreferences = Schema.Struct({
  taskCompleted: Schema.optional(Schema.Boolean),
  taskNeedsInput: Schema.optional(Schema.Boolean),
  taskFailed: Schema.optional(Schema.Boolean),
  routineResult: Schema.optional(Schema.Boolean),
  chatReply: Schema.optional(Schema.Boolean),
});
const decodeStoredPreferences = Schema.decodeUnknownEffect(
  Schema.fromJsonString(StoredPreferences),
);
const encodePreferences = Schema.encodeSync(Schema.fromJsonString(PersonalPushPreferences));
const encodePayload = Schema.encodeSync(Schema.fromJsonString(PersonalPushPayload));
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const isPushError = Schema.is(PersonalPushError);

const vapidFromBytes = (bytes: Uint8Array) =>
  vapidKeyPairFromJwk(decodeJson(Buffer.from(bytes).toString("utf8")) as NodeCrypto.JsonWebKey);

interface OutboxDueRow {
  readonly eventId: string;
  readonly subscriptionId: string;
  readonly payloadJson: string;
  readonly attempts: number;
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth: string;
}

interface GroupThreadForMemberRow {
  readonly threadId: string;
}

interface GroupForRoundRow {
  readonly name: string;
  readonly threadId: string;
  readonly hasVerdict: number;
}

export interface PersonalPushSentSince {
  readonly known: boolean;
  readonly pushes: ReadonlyArray<{ readonly url: string; readonly sentAt: string }>;
}

/** Most pushes one answer lists; a resume window never holds more. */
export const SENT_SINCE_MAX = 20;

/** The deep link a stored payload opens, or null if it has none. */
function storedPayloadUrl(payloadJson: string): string | null {
  try {
    const payload = decodeJson(payloadJson) as { url?: unknown } | null;
    const url = payload?.url;
    return typeof url === "string" && url.startsWith("/") && !url.startsWith("//") ? url : null;
  } catch {
    return null;
  }
}

export class PersonalPushService extends Context.Service<
  PersonalPushService,
  {
    readonly publicKey: () => Effect.Effect<string, PersonalPushError>;
    readonly getSettings: () => Effect.Effect<PersonalPushSettings, PersonalPushError>;
    /**
     * Stores the browser subscription for the calling session; only that
     * session's pushes reach it, and it stops when the session ends.
     */
    readonly subscribe: (
      input: PersonalPushSubscribeInput & { readonly sessionId: string },
    ) => Effect.Effect<PersonalPushSubscriptionId, PersonalPushError>;
    readonly unsubscribe: (input: {
      readonly endpoint: string;
    }) => Effect.Effect<void, PersonalPushError>;
    readonly test: (input: {
      readonly endpoint?: string | undefined;
    }) => Effect.Effect<number, PersonalPushError>;
    /**
     * Stores a phone push token for the calling session. The token is kept
     * even when the server has no Firebase key; `delivery` says whether a
     * push can be sent to it.
     */
    readonly registerFcm: (
      input: PersonalPushFcmRegisterInput & { readonly sessionId: string },
    ) => Effect.Effect<PersonalPushFcmRegisterResult, PersonalPushError>;
    readonly unregisterFcm: (input: {
      readonly token: string;
      readonly sessionId: string;
    }) => Effect.Effect<void, PersonalPushError>;
    /**
     * A socket moved from an expired session to its live successor: moves the
     * browser and phone rows of `from` to `to`. A failure is logged and never
     * blocks the move.
     */
    readonly followSession: (from: string, to: string) => Effect.Effect<void>;
    readonly setPreferences: (
      preferences: PersonalPushPreferences,
    ) => Effect.Effect<PersonalPushPreferences, PersonalPushError>;
    /** Queues the notification a task transition earns (deduped per transition). */
    readonly notifyTask: (task: PersonalTask) => Effect.Effect<void>;
    /**
     * A bot ended its turn in a chat. Notifies only when nothing more
     * specific covers it: see the guards in the implementation.
     */
    readonly notifyChatReply: (input: {
      readonly threadId: ThreadId;
      /** The session stamp the turn ended on; also the per-turn dedupe key. */
      readonly turnEndedAt: string;
      /** True when awaited background work is still running and will wake the bot. */
      readonly waitingOnBackground?: boolean;
    }) => Effect.Effect<void>;
    /** A bot said something with send_to_user while its turn goes on (sentMessages.ts). */
    readonly notifySentMessage: (input: {
      readonly threadId: ThreadId;
      readonly messageId: MessageId;
      readonly text: string;
    }) => Effect.Effect<void>;
    /** Queues a group's one notification when its round ends (deduped per ending). */
    readonly notifyGroupRound: (round: PersonalGroupRound) => Effect.Effect<void>;
    /** Feeds one orchestration event in (the start() stream uses this). */
    readonly ingestDomainEvent: (event: PersonalEngine.PersonalThreadEvent) => Effect.Effect<void>;
    /**
     * One connection says which chat it has open and visible (null = none).
     * Notifications for that chat are held back while it is being read.
     */
    readonly reportViewing: (input: {
      readonly connectionId: string;
      readonly threadId: ThreadId | null;
    }) => Effect.Effect<void>;
    /** The connection went away: it views nothing. */
    readonly dropConnection: (connectionId: string) => Effect.Effect<void>;
    /** One connection says whether its app is on screen (heartbeat while it is). */
    readonly reportForeground: (input: {
      readonly connectionId: string;
      readonly foreground: boolean;
    }) => Effect.Effect<void>;
    /**
     * In-app notifications for one connection. While the stream is open and
     * the connection reports itself in front, notifications come here instead
     * of web push; one the page does not acknowledge within
     * IN_APP_ACK_TIMEOUT_MS goes out as web push after all.
     */
    readonly inApp: (connectionId: string) => Stream.Stream<PersonalPushInAppNotification>;
    /** The page showed (or deliberately skipped) an in-app notification. */
    readonly ackInApp: (input: { readonly id: string }) => Effect.Effect<void>;
    /**
     * A team lead created, edited or removed a bot on its team. Always sent
     * (no preference, and the lead's own mute does not silence it): the user
     * asked to hear about every one. Opens the Team screen.
     */
    readonly notifyTeamBotChange: (input: {
      readonly actionId: string;
      readonly leadBotId: string;
      readonly title: string;
      readonly body: string;
      /** Where a tap opens; the Team screen when absent (a confirm request opens the lead's chat). */
      readonly url?: string | undefined;
    }) => Effect.Effect<void, PersonalPushError>;
    /** Queues the one "provider is failing for your bots" alert for this version. */
    readonly notifyProviderBroken: (input: {
      readonly instanceId: string;
      readonly label: string;
      readonly version: string;
    }) => Effect.Effect<void>;
    /**
     * Queues one "the prepaid balance is low" or "is empty" alert. The caller
     * owns the once-per-low-spell rule and persists the warned flag, so `at`
     * is what makes each spell its own outbox event: a later drop after a
     * top-up must notify again, and an event id is deduped for days.
     */
    readonly notifyDeepSeekBalanceLow: (input: {
      readonly instanceId: string;
      readonly label: string;
      readonly balance: string;
      readonly empty: boolean;
      /** When this reading was made, ISO; identifies the spell. */
      readonly at: string;
    }) => Effect.Effect<void>;
    /**
     * Queues one "Laptop problem" alert for health checks that newly failed.
     * The caller owns the once-per-failure rule and persists what it
     * announced; `at` makes each spell its own outbox event.
     */
    readonly notifySystemHealth: (input: {
      readonly fresh: ReadonlyArray<SystemHealthCheck>;
      readonly at: string;
    }) => Effect.Effect<void>;
    /**
     * Queues the one "Waiting on you" reminder for a goal step that waits on
     * the owner. The caller owns the one-reminder rule and records it on the
     * step; `since` (when the wait or its snooze began) makes each wait its own
     * outbox event.
     */
    readonly notifyGoalWaiting: (input: {
      readonly project: PersonalProject;
      readonly stepLabel: string;
      readonly since: string;
    }) => Effect.Effect<void>;
    /** Queues one pass: send due messages, expire and prune old rows. */
    /**
     * Pushes delivered to the push service for the device subscribed at
     * `endpoint` since `since` (ISO), oldest first: the url each opens and when
     * it was sent. `known` is false when no device has that endpoint. The page
     * asks this when the app comes back without a notification tap, because
     * on iOS neither the worker's own list nor getNotifications() survives a
     * resume (1 Oct 07:16:59 push, 07:18:46 resume: both empty).
     */
    readonly sentSince: (input: {
      readonly endpoint: string;
      readonly since: string;
    }) => Effect.Effect<PersonalPushSentSince, PersonalPushError>;
    readonly sweep: Effect.Effect<void>;
    /** Resolves when every queued send pass has finished. */
    readonly drain: Effect.Effect<void>;
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/personal/push/PersonalPushService") {}

/** @public Service construction is part of the canonical Effect module API. */
export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const transport = yield* PersonalPushTransport;
  const botRepository = yield* PersonalBotRepository.PersonalBotRepository;
  const tasks = yield* Effect.serviceOption(PersonalTaskService.PersonalTaskService);
  const engine = yield* Effect.serviceOption(PersonalEngine.PersonalEngine);
  const groups = yield* Effect.serviceOption(PersonalGroupService.PersonalGroupService);
  const fcm = yield* FcmSender.FcmSender;
  const phoneTokens = makeFcmTokenStore(sql);

  const fail = (message: string, cause?: unknown) =>
    new PersonalPushError({ message, ...(cause === undefined ? {} : { cause }) });

  const storageFailure =
    (operation: string) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, PersonalPushError, R> =>
      effect.pipe(
        Effect.mapError((cause) =>
          isPushError(cause) ? cause : fail(`Personal notifications ${operation} failed.`, cause),
        ),
      );

  // Generated once and kept in the server secret store; the private key never
  // leaves it and only the public half is ever sent to a client.
  let vapidCache: VapidKeyPair | null = null;
  const vapid = Effect.gen(function* () {
    if (vapidCache !== null) return vapidCache;
    const stored = yield* secrets.get(PERSONAL_PUSH_VAPID_SECRET);
    if (Option.isSome(stored)) {
      vapidCache = vapidFromBytes(stored.value);
      return vapidCache;
    }
    const generated = generateVapidKeyPair();
    const encoded = new Uint8Array(Buffer.from(encodeJson(generated.privateJwk), "utf8"));
    yield* secrets
      .create(PERSONAL_PUSH_VAPID_SECRET, encoded)
      .pipe(Effect.catchIf(ServerSecretStore.isSecretAlreadyExistsError, () => Effect.void));
    // Read back: a concurrent first use may have won the create.
    const winner = yield* secrets.get(PERSONAL_PUSH_VAPID_SECRET);
    if (Option.isNone(winner)) {
      return yield* fail("The notification key could not be stored.");
    }
    vapidCache = vapidFromBytes(winner.value);
    return vapidCache;
  });

  const readPreferences = botRepository.getMeta({ key: PREFERENCES_META_KEY }).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(PERSONAL_PUSH_DEFAULT_PREFERENCES),
        onSome: (raw) =>
          decodeStoredPreferences(raw).pipe(
            Effect.map((stored): PersonalPushPreferences => {
              const merged = { ...PERSONAL_PUSH_DEFAULT_PREFERENCES };
              for (const key of Object.keys(merged) as Array<keyof PersonalPushPreferences>) {
                const value = stored[key];
                if (value !== undefined) merged[key] = value;
              }
              return merged;
            }),
            Effect.orElseSucceed(() => PERSONAL_PUSH_DEFAULT_PREFERENCES),
          ),
      }),
    ),
  );

  const listDevices = Effect.gen(function* () {
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    return yield* sql`
      SELECT subscription_id AS "subscriptionId", endpoint AS "endpoint",
             device_label AS "deviceLabel", created_at AS "createdAt",
             last_success_at AS "lastSuccessAt", last_failure_at AS "lastFailureAt",
             last_error AS "lastError"
      FROM personal_push_subscriptions
      WHERE auth_session_id IN ${liveSessionIds(sql, nowIso)}
      ORDER BY created_at ASC
    `;
  }).pipe(
    Effect.flatMap((rows) => Effect.forEach(rows, (row) => decodeSubscriptionRow(row))),
    Effect.map((rows) =>
      rows.map(({ endpoint, ...row }): PersonalPushDevice => ({
        ...row,
        endpointHost: new URL(endpoint).hostname,
      })),
    ),
  );

  /**
   * Queues `payload` for each subscription; returns how many rows were new.
   * `notBeforeIso` holds it in the outbox until then (quiet hours); the sweep
   * only sends rows that are due.
   */
  const enqueue = (
    eventId: string,
    payload: PersonalPushPayload,
    endpoint?: string,
    notBeforeIso?: string,
  ) =>
    Effect.gen(function* () {
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const inserted = yield* sql<{ readonly subscriptionId: string }>`
        INSERT INTO personal_notification_outbox (
          event_id, subscription_id, payload_json, attempts, status, next_attempt_at,
          last_error, created_at, updated_at
        )
        SELECT ${eventId}, subscription_id, ${encodePayload(payload)}, 0, 'pending',
               ${notBeforeIso ?? nowIso}, NULL, ${nowIso}, ${nowIso}
        FROM personal_push_subscriptions
        -- SQLite needs a WHERE on INSERT ... SELECT ... ON CONFLICT to parse it.
        WHERE auth_session_id IN ${liveSessionIds(sql, nowIso)}
          AND ${endpoint === undefined ? sql`1 = 1` : sql`endpoint = ${endpoint}`}
        ON CONFLICT (event_id, subscription_id) DO NOTHING
        RETURNING subscription_id AS "subscriptionId"
      `;
      return inserted.length;
    });

  const sendOne = Effect.fn("PersonalPushService.sendOne")(function* (
    row: OutboxDueRow,
    keys: VapidKeyPair,
  ) {
    const now = yield* DateTime.now;
    const nowIso = DateTime.formatIso(now);
    const request = yield* Effect.try({
      try: () =>
        buildWebPushRequest({
          endpoint: row.endpoint,
          p256dh: row.p256dh,
          auth: row.auth,
          payload: row.payloadJson,
          vapid: keys,
          subject: VAPID_SUBJECT,
          nowSeconds: Math.floor(DateTime.toEpochMillis(now) / 1000),
          ttlSeconds: MESSAGE_TTL_SECONDS,
        }),
      catch: sendError,
    }).pipe(Effect.result);
    const outcome =
      request._tag === "Failure"
        ? { kind: "fatal" as const, error: request.failure.message }
        : yield* transport.send(request.success).pipe(
            Effect.map(({ status }) =>
              status >= 200 && status < 300
                ? { kind: "sent" as const }
                : status === 404 || status === 410
                  ? { kind: "gone" as const, error: `Push service answered ${status}.` }
                  : status === 429 || status >= 500
                    ? { kind: "retry" as const, error: `Push service answered ${status}.` }
                    : { kind: "fatal" as const, error: `Push service answered ${status}.` },
            ),
            Effect.catch((error) =>
              Effect.succeed({ kind: "retry" as const, error: error.message }),
            ),
          );
    switch (outcome.kind) {
      case "sent":
        yield* sql`
          UPDATE personal_notification_outbox
          SET status = 'sent', attempts = attempts + 1, last_error = NULL, updated_at = ${nowIso}
          WHERE event_id = ${row.eventId} AND subscription_id = ${row.subscriptionId}
        `;
        yield* sql`
          UPDATE personal_push_subscriptions
          SET last_success_at = ${nowIso}, last_error = NULL, updated_at = ${nowIso}
          WHERE subscription_id = ${row.subscriptionId}
        `;
        return;
      case "gone":
        // The browser dropped the subscription: forget the device and
        // everything still queued for it.
        yield* sql`
          UPDATE personal_notification_outbox
          SET status = 'failed', last_error = ${outcome.error}, updated_at = ${nowIso}
          WHERE subscription_id = ${row.subscriptionId} AND status = 'pending'
        `;
        yield* sql`DELETE FROM personal_push_subscriptions WHERE subscription_id = ${row.subscriptionId}`;
        return;
      case "retry":
      case "fatal": {
        const attempts = row.attempts + 1;
        const backoff = PERSONAL_PUSH_BACKOFF_SECONDS[attempts - 1];
        const giveUp =
          outcome.kind === "fatal" ||
          attempts >= PERSONAL_PUSH_MAX_ATTEMPTS ||
          backoff === undefined;
        const nextAttempt = giveUp
          ? nowIso
          : DateTime.formatIso(DateTime.add(now, { seconds: backoff }));
        yield* sql`
          UPDATE personal_notification_outbox
          SET status = ${giveUp ? "failed" : "pending"}, attempts = ${attempts},
              next_attempt_at = ${nextAttempt}, last_error = ${outcome.error},
              updated_at = ${nowIso}
          WHERE event_id = ${row.eventId} AND subscription_id = ${row.subscriptionId}
        `;
        yield* sql`
          UPDATE personal_push_subscriptions
          SET last_failure_at = ${nowIso}, last_error = ${outcome.error}, updated_at = ${nowIso}
          WHERE subscription_id = ${row.subscriptionId}
        `;
        return;
      }
    }
  });

  const sweepOnce = Effect.gen(function* () {
    const now = yield* DateTime.now;
    const nowIso = DateTime.formatIso(now);
    const expiredBefore = DateTime.formatIso(
      DateTime.subtract(now, { hours: PENDING_EXPIRY_HOURS }),
    );
    const prunedBefore = DateTime.formatIso(DateTime.subtract(now, { days: RETENTION_DAYS }));
    yield* sql`
      UPDATE personal_notification_outbox
      SET status = 'expired', updated_at = ${nowIso}
      WHERE status = 'pending' AND created_at < ${expiredBefore}
    `;
    yield* sql`
      DELETE FROM personal_notification_outbox
      WHERE status <> 'pending' AND updated_at < ${prunedBefore}
    `;
    yield* phoneTokens.pruneNotifications;
    // Sign-outs, revokes and expiry end a browser's pushes: drop those devices
    // first, and let the due query below match live sessions only, so a
    // subscription that was missed here still cannot be sent to.
    yield* purgeDeadPushRecipients(sql);
    const due = yield* sql<OutboxDueRow>`
      SELECT o.event_id AS "eventId", o.subscription_id AS "subscriptionId",
             o.payload_json AS "payloadJson", o.attempts AS "attempts",
             s.endpoint AS "endpoint", s.p256dh AS "p256dh", s.auth AS "auth"
      FROM personal_notification_outbox o
      JOIN personal_push_subscriptions s ON s.subscription_id = o.subscription_id
      WHERE o.status = 'pending' AND o.next_attempt_at <= ${nowIso}
        AND s.auth_session_id IN ${liveSessionIds(sql, nowIso)}
      ORDER BY o.created_at ASC
      LIMIT ${BATCH_SIZE}
    `;
    if (due.length === 0) return;
    const keys = yield* vapid;
    for (const row of due) {
      yield* sendOne(row, keys);
    }
  });

  const worker = yield* makeDrainableWorker(() =>
    sweepOnce.pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("personal notifications sweep failed", {
              cause: Cause.pretty(cause),
            }),
      ),
    ),
  );
  const kick = worker.enqueue("sweep");

  const publicKey: PersonalPushService["Service"]["publicKey"] = () =>
    vapid.pipe(
      Effect.map((keys) => base64UrlEncode(keys.publicKey)),
      storageFailure("key"),
    );

  const getSettings: PersonalPushService["Service"]["getSettings"] = () =>
    Effect.gen(function* () {
      const [key, preferences, devices] = yield* Effect.all([vapid, readPreferences, listDevices]);
      return {
        publicKey: base64UrlEncode(key.publicKey),
        preferences,
        devices,
      } satisfies PersonalPushSettings;
    }).pipe(storageFailure("settings"));

  const subscribe: PersonalPushService["Service"]["subscribe"] = (input) =>
    Effect.gen(function* () {
      if (!isAllowedPushEndpoint(input.endpoint)) {
        return yield* fail("This is not a browser push service endpoint.");
      }
      const p256dh = base64UrlDecode(input.keys.p256dh);
      const auth = base64UrlDecode(input.keys.auth);
      if (p256dh.length !== 65 || p256dh[0] !== 0x04 || auth.length !== 16) {
        return yield* fail("The subscription keys are malformed.");
      }
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const live = yield* sql<{ readonly sessionId: string }>`
        SELECT session_id AS "sessionId" FROM auth_sessions
        WHERE session_id = ${input.sessionId} AND session_id IN ${liveSessionIds(sql, nowIso)}
      `;
      if (live.length === 0) {
        return yield* fail("This sign-in cannot register for notifications.");
      }
      const rows = yield* sql<{ readonly subscriptionId: PersonalPushSubscriptionId }>`
        INSERT INTO personal_push_subscriptions (
          subscription_id, endpoint, p256dh, auth, device_label, auth_session_id,
          created_at, updated_at
        )
        VALUES (
          ${NodeCrypto.randomUUID()}, ${input.endpoint}, ${input.keys.p256dh}, ${input.keys.auth},
          ${input.deviceLabel?.trim() ?? ""}, ${input.sessionId}, ${nowIso}, ${nowIso}
        )
        ON CONFLICT (endpoint) DO UPDATE SET
          p256dh = excluded.p256dh,
          auth = excluded.auth,
          device_label = excluded.device_label,
          auth_session_id = excluded.auth_session_id,
          updated_at = excluded.updated_at
        RETURNING subscription_id AS "subscriptionId"
      `;
      const subscriptionId = rows[0]?.subscriptionId;
      if (subscriptionId === undefined) {
        return yield* fail("The subscription could not be stored.");
      }
      return subscriptionId;
    }).pipe(storageFailure("subscribe"));

  const unsubscribe: PersonalPushService["Service"]["unsubscribe"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`
          DELETE FROM personal_notification_outbox
          WHERE subscription_id IN (
            SELECT subscription_id FROM personal_push_subscriptions WHERE endpoint = ${input.endpoint}
          )
        `;
          yield* sql`DELETE FROM personal_push_subscriptions WHERE endpoint = ${input.endpoint}`;
        }),
      )
      .pipe(storageFailure("unsubscribe"));

  const test: PersonalPushService["Service"]["test"] = (input) =>
    Effect.gen(function* () {
      const eventId = `test:${NodeCrypto.randomUUID()}`;
      const queued = yield* enqueue(
        eventId,
        { title: "Bots", body: "Test notification", url: "/bots/settings/notifications" },
        input.endpoint,
      );
      if (queued > 0) yield* kick;
      const phone =
        input.endpoint === undefined
          ? yield* sendPhoneData(
              `phone-${eventId}`,
              { kind: "test", botId: "", threadId: "", requestId: null },
              "Test notification",
              "test",
            )
          : { sent: 0, configured: true };
      const total = queued + phone.sent;
      if (total === 0) {
        const phoneWaiting = !phone.configured && (yield* phoneTokens.list).length > 0;
        return yield* fail(
          phoneWaiting
            ? "Phone push is not set up on the server."
            : "No device is subscribed to notifications yet.",
        );
      }
      return total;
    }).pipe(storageFailure("test"));

  const registerFcm: PersonalPushService["Service"]["registerFcm"] = (input) =>
    Effect.gen(function* () {
      const subject = yield* phoneTokens.subjectOfSession(input.sessionId);
      if (Option.isNone(subject)) {
        return yield* fail("This sign-in cannot register for phone push.");
      }
      yield* phoneTokens.register({
        token: input.token,
        appVersion: input.appVersion,
        sessionId: input.sessionId,
        subject: subject.value,
      });
      const config = yield* fcm.config;
      return { delivery: config.kind === "ready" ? "ready" : "disabled" } as const;
    }).pipe(storageFailure("phone registration"));

  const unregisterFcm: PersonalPushService["Service"]["unregisterFcm"] = (input) =>
    Effect.gen(function* () {
      const subject = yield* phoneTokens.subjectOfSession(input.sessionId);
      if (Option.isNone(subject)) return;
      yield* phoneTokens.removeForSubject(input.token, subject.value);
    }).pipe(storageFailure("phone unregistration"));

  const followSession: PersonalPushService["Service"]["followSession"] = (from, to) =>
    followSessionSuccessor(sql, from, to).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("push rows could not follow the successor session", { cause }),
      ),
    );

  const setPreferences: PersonalPushService["Service"]["setPreferences"] = (preferences) =>
    botRepository
      .setMeta({ key: PREFERENCES_META_KEY, value: encodePreferences(preferences) })
      .pipe(Effect.as(preferences), storageFailure("preferences"));

  const presence = new ViewingPresence();

  // Last "opened" write per chat, so the 10 s heartbeat writes once a minute.
  const viewedWrittenAtMs = new Map<string, number>();

  // Presence holds the ids reportViewing was given, so a stored one is a ThreadId.
  const recordViewed = (threadId: ThreadId | string, now: DateTime.Utc) =>
    Effect.sync(() => viewedWrittenAtMs.set(threadId, DateTime.toEpochMillis(now))).pipe(
      Effect.andThen(
        botRepository.recordThreadViewed({
          threadId: threadId as ThreadId,
          viewedAt: DateTime.formatIso(now),
        }),
      ),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("personal chat viewed time not recorded", {
              threadId,
              cause: Cause.pretty(cause),
            }),
      ),
    );

  const reportViewing: PersonalPushService["Service"]["reportViewing"] = (input) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const nowMs = DateTime.toEpochMillis(now);
      const previous = presence.current(input.connectionId, nowMs);
      presence.report(input.connectionId, input.threadId, nowMs);
      // Leaving a chat (closed, another chat, page hidden) stamps it viewed
      // now, unthrottled: a reply that landed while it was open must not read
      // as unread on the Bots list (personalBots.list `unread`).
      if (previous !== null && previous !== input.threadId) yield* recordViewed(previous, now);
      if (input.threadId === null) return;
      // A finished task chat's auto-archive clock restarts while it is open
      // (PersonalTaskChatArchiveService reads last_viewed_at).
      const writtenAtMs = viewedWrittenAtMs.get(input.threadId);
      if (writtenAtMs !== undefined && nowMs - writtenAtMs < TASK_CHAT_VIEWED_WRITE_INTERVAL_MS) {
        return;
      }
      yield* recordViewed(input.threadId, now);
    });

  const dropConnection: PersonalPushService["Service"]["dropConnection"] = (connectionId) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const previous = presence.current(connectionId, DateTime.toEpochMillis(now));
      presence.drop(connectionId);
      foreground.drop(connectionId);
      // A socket that closed with a chat open (reload, app switched away
      // without a last report) counts as leaving it.
      if (previous !== null) yield* recordViewed(previous, now);
    });

  // In-app delivery (see PersonalPushService.inApp). One hub for every
  // listening connection; each envelope names the connections it is for.
  const foreground = new ForegroundPresence();
  const inAppHub = yield* PubSub.unbounded<{
    readonly targets: ReadonlyArray<string>;
    readonly notification: PersonalPushInAppNotification;
  }>();
  const inAppAcks = new Map<string, Deferred.Deferred<void>>();
  const inAppRecent: string[] = [];

  const reportForeground: PersonalPushService["Service"]["reportForeground"] = (input) =>
    Effect.gen(function* () {
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      foreground.report(input.connectionId, input.foreground, nowMs);
    });

  const inApp: PersonalPushService["Service"]["inApp"] = (connectionId) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(inAppHub);
        yield* Effect.acquireRelease(
          Effect.sync(() => foreground.listen(connectionId)),
          (release) => Effect.sync(release),
        );
        return Stream.fromSubscription(subscription).pipe(
          Stream.filter((envelope) => envelope.targets.includes(connectionId)),
          Stream.map((envelope) => envelope.notification),
        );
      }),
    );

  const ackInApp: PersonalPushService["Service"]["ackInApp"] = (input) =>
    Effect.suspend(() => {
      const waiting = inAppAcks.get(input.id);
      return waiting === undefined ? Effect.void : Deferred.succeed(waiting, undefined);
    }).pipe(Effect.asVoid);

  /**
   * Sends one notification by the right path. With a connection in front and
   * listening, it goes over the socket as an in-app banner, and web push only
   * if no page acknowledges it in time. Otherwise, or with nobody in front,
   * it is queued for web push as before. One log line per notification says
   * which path it took.
   *
   * A notification about a chat some connection says it is reading
   * (`viewing`) goes to those connections only, and the page acknowledges it
   * without a banner when it is on screen and showing `viewing.quietPath`.
   * "Viewing" is a report, not a fact: iOS can lock the phone without telling
   * the page, so an unconfirmed one goes out as web push like any other.
   *
   * A notification from a bot the owner muted takes neither path: it is
   * logged as `path: muted` and dropped. Unread and attention counts in the
   * app come from thread state, not from here, so they still update.
   */
  const isThreadSnoozed = (threadId: string, nowMs: number) => {
    const nowIso = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
    return sql<{ readonly one: number }>`
      SELECT 1 AS "one" FROM personal_bot_threads
      WHERE thread_id = ${threadId} AND snoozed_until > ${nowIso}
      UNION ALL
      SELECT 1 AS "one" FROM personal_groups
      WHERE thread_id = ${threadId} AND snoozed_until > ${nowIso}
      LIMIT 1
    `.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed(false),
      ),
    );
  };

  /**
   * Sends the data-only phone push for one notification. The push carries
   * ids; the phone asks the server for the text. A row per receiving subject
   * is written first, because the phone fetches content the moment the push
   * lands, and a replayed notification finds its rows and sends nothing.
   * Sign-out is enforced twice: revoke removes its tokens, and this purges
   * revoked sessions' tokens again before it reads them.
   */
  const sendPhoneData = (
    eventId: string,
    target: PhoneTarget,
    body: string | null,
    scope: "fan-out" | "test",
  ) =>
    Effect.gen(function* () {
      const config = yield* fcm.config;
      if (config.kind === "disabled") return { sent: 0, configured: false };
      yield* purgeDeadPushRecipients(sql);
      const tokens = yield* phoneTokens.list;
      if (tokens.length === 0) return { sent: 0, configured: true };
      const fresh = yield* phoneTokens.recordNotification(
        {
          notificationId: eventId,
          kind: target.kind,
          botId: target.botId,
          threadId: target.threadId,
          requestId: target.requestId,
          body,
        },
        [...new Set(tokens.map((row) => row.subject))],
      );
      const targets = tokens.filter((row) => fresh.has(row.subject));
      if (targets.length === 0) return { sent: 0, configured: true };
      const results = yield* fcm.send(
        targets.map((row) => row.token),
        {
          kind: target.kind,
          notificationId: eventId,
          botId: target.botId,
          threadId: target.threadId,
          v: PHONE_PUSH_DATA_VERSION,
        },
      );
      let sent = 0;
      for (const { token, outcome } of results) {
        if (outcome._tag === "Sent") {
          sent += 1;
          yield* phoneTokens.markSent(token);
        } else if (outcome._tag === "TokenGone") {
          yield* phoneTokens.removeToken(token);
        } else {
          yield* phoneTokens.markError(token, outcome.reason);
        }
      }
      yield* Effect.logInfo("personal notification path", {
        eventId,
        path: scope === "test" ? "phone-test" : "phone",
        tokens: targets.length,
        sent,
      });
      return { sent, configured: true };
    });

  const viaPhone = (eventId: string, target: PhoneTarget, body: string | null) =>
    sendPhoneData(eventId, target, body, "fan-out").pipe(
      Effect.asVoid,
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("personal notifications could not send a phone push", { eventId }),
      ),
    );

  const deliver = (
    eventId: string,
    requested: PersonalPushPayload,
    options: {
      readonly preview?: string | undefined;
      readonly viewing?: { readonly threadId: string; readonly quietPath: string } | undefined;
      /** The bot this notification is from; its mute silences it. Groups and provider alerts have none. */
      readonly bot?: Option.Option<PersonalBot> | undefined;
      /** Quiet hours (see claudeCodeReview/quietHours.ts): no in-app, and web push held until then. */
      readonly deferPushUntilMs?: number | undefined;
      /** The phone push for this notification, when it has a bot and a chat to open. */
      readonly phone?: PhoneTarget | undefined;
    } = {},
  ) =>
    Effect.gen(function* () {
      // A bot with hidden previews keeps its text out of every path below: the
      // outbox row, the web push and the in-app banner all carry the neutral line.
      const hideText = options.bot !== undefined && botHidesPreviews(options.bot);
      const payload: PersonalPushPayload = hideText
        ? { ...requested, body: HIDDEN_PREVIEW_PUSH_BODY }
        : requested;
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      if (options.bot !== undefined && isBotNotificationMuted(options.bot, nowMs)) {
        const bot = Option.getOrThrow(options.bot);
        yield* Effect.logInfo("personal notification path", {
          eventId,
          path: "muted",
          botId: bot.botId,
          mutedUntil:
            bot.notificationsMutedUntil == null
              ? null
              : DateTime.formatIso(bot.notificationsMutedUntil),
        });
        return;
      }
      // A snoozed chat (or group) stays quiet until it wakes; the wake itself
      // marks it unread. Like a mute, only this path is dropped: counts and the
      // chat's own state still update.
      if (
        options.viewing !== undefined &&
        (yield* isThreadSnoozed(options.viewing.threadId, nowMs))
      ) {
        yield* Effect.logInfo("personal notification path", {
          eventId,
          path: "snoozed",
          threadId: options.viewing.threadId,
        });
        return;
      }
      if (options.deferPushUntilMs !== undefined && options.deferPushUntilMs > nowMs) {
        const notBefore = DateTime.formatIso(DateTime.makeUnsafe(options.deferPushUntilMs));
        const queued = yield* enqueue(eventId, payload, undefined, notBefore);
        if (queued > 0) {
          yield* Effect.logInfo("personal notification path", {
            eventId,
            path: "push-deferred",
            notBefore,
          });
        }
        return;
      }
      const viewers =
        options.viewing === undefined ? [] : presence.viewers(options.viewing.threadId, nowMs);
      const confirming = viewers.length > 0;
      const targets = confirming
        ? viewers.filter((connectionId) => foreground.isListening(connectionId))
        : foreground.targets(nowMs);
      const viaPush = (path: "push" | "push-after-in-app" | "push-after-viewing") =>
        Effect.gen(function* () {
          const queued = yield* enqueue(eventId, payload);
          if (queued > 0) {
            yield* Effect.logInfo("personal notification path", { eventId, path });
            yield* kick;
          }
          if (options.phone !== undefined) {
            yield* viaPhone(
              eventId,
              options.phone,
              hideText ? null : (options.phone.text ?? requested.body),
            );
          }
        });
      if (targets.length === 0) return yield* viaPush(confirming ? "push-after-viewing" : "push");
      // A replayed event (same id) never shows a second banner.
      if (inAppRecent.includes(eventId)) return;
      inAppRecent.push(eventId);
      if (inAppRecent.length > IN_APP_RECENT_IDS) inAppRecent.shift();
      const acked = yield* Deferred.make<void>();
      inAppAcks.set(eventId, acked);
      const { tag: _tag, ...shown } = payload;
      yield* PubSub.publish(inAppHub, {
        targets,
        notification: {
          id: eventId,
          ...shown,
          ...(options.preview === undefined || hideText ? {} : { preview: options.preview }),
          ...(options.viewing === undefined ? {} : { quietPath: options.viewing.quietPath }),
        },
      });
      yield* Effect.forkDetach(
        Effect.gen(function* () {
          const answer = yield* Deferred.await(acked).pipe(
            Effect.timeoutOption(IN_APP_ACK_TIMEOUT_MS),
          );
          inAppAcks.delete(eventId);
          if (Option.isSome(answer)) {
            yield* Effect.logInfo("personal notification path", {
              eventId,
              path: confirming ? "viewing-confirmed" : "in-app",
              connections: targets.length,
            });
            return;
          }
          yield* viaPush(confirming ? "push-after-viewing" : "push-after-in-app");
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("personal notifications could not fall back to push", {
              eventId,
              cause: Cause.pretty(cause),
            }),
          ),
        ),
      );
    });

  /** The newest assistant text in a chat, for the in-app banner and the phone's fetch. */
  const latestReply = (threadId: ThreadId) =>
    Option.isSome(engine)
      ? engine.value.latestAssistantMessage({ threadId }).pipe(
          Effect.map(Option.getOrUndefined),
          Effect.orElseSucceed(() => undefined),
        )
      : Effect.succeed(undefined);

  /** The turn's last words are ones it already sent with send_to_user, which alerted then. */
  const alreadySent = (threadId: ThreadId, reply: PersonalEngine.PersonalMessageView) =>
    isSentMessageId(reply.id)
      ? Effect.succeed(true)
      : Option.isNone(engine)
        ? Effect.succeed(false)
        : engine.value
            .messageById(sentMessageId({ threadId, turnId: reply.turnId, text: reply.text }))
            .pipe(
              Effect.map(Option.isSome),
              Effect.orElseSucceed(() => false),
            );

  /** The run's notify mode and the bot's notify_user call; all null for a task that has neither. */
  const readTaskNotifyState = (taskId: string): Effect.Effect<TaskNotifyState> =>
    sql<{
      readonly mode: string | null;
      readonly decision: number | null;
      readonly message: string | null;
    }>`
      SELECT notify_mode AS "mode", notify_decision AS "decision", notify_message AS "message"
      FROM personal_tasks WHERE task_id = ${taskId}
    `.pipe(
      Effect.map((rows): TaskNotifyState =>
        rows[0] === undefined
          ? { mode: null, decision: null, message: null }
          : {
              mode:
                rows[0].mode === "always" ||
                rows[0].mode === "bot_decides" ||
                rows[0].mode === "never"
                  ? rows[0].mode
                  : null,
              decision: rows[0].decision === null ? null : rows[0].decision === 1,
              message: rows[0].message,
            },
      ),
      // A state we cannot read must not swallow a notification: behave as today.
      Effect.orElseSucceed((): TaskNotifyState => ({ mode: null, decision: null, message: null })),
    );

  /**
   * The chat a plain bot chat's pending sign-in or secret request is on, for
   * the body of its notification: the request's own label (the host a sign-in
   * opens, the name a secret was asked for). Null when the chat has neither.
   *
   * Index lookups only: pending rows are a handful at a time, and the login
   * table is indexed by thread; the secret table's status index keeps its own
   * scan to the pending rows.
   */
  const pendingChatRequest = (
    threadId: string,
  ): Effect.Effect<{
    readonly kind: ChatNeedsInputKind;
    readonly detail: string;
    readonly requestId: string;
  } | null> =>
    Effect.gen(function* () {
      const logins = yield* sql<{ readonly label: string; readonly requestId: string }>`
        SELECT label, request_id AS "requestId" FROM personal_login_requests
        WHERE thread_id = ${threadId} AND status = 'pending'
        ORDER BY created_at DESC LIMIT 1
      `;
      if (logins[0] !== undefined) {
        return {
          kind: "sign-in" as const,
          detail: logins[0].label,
          requestId: logins[0].requestId,
        };
      }
      const secrets = yield* sql<{ readonly label: string; readonly requestId: string }>`
        SELECT label, request_id AS "requestId" FROM personal_secret_requests
        WHERE status = 'pending' AND thread_id = ${threadId}
        ORDER BY created_at DESC LIMIT 1
      `;
      if (secrets[0] !== undefined) {
        return {
          kind: "secret" as const,
          detail: secrets[0].label,
          requestId: secrets[0].requestId,
        };
      }
      return null;
    }).pipe(Effect.orElseSucceed(() => null));

  /**
   * A plain bot chat - the owner's own chat with a bot, not a task's, a
   * routine's or a group member's chat - with its bot. Null for every other
   * chat: task and routine chats already have `task_needs_input`, and a group
   * member's thread buzzes once with its round. `expectedBotId` re-checks the
   * link when the caller already knows which bot the chat belongs to.
   */
  const plainChat = (
    threadId: ThreadId,
    expectedBotId: string | null,
  ): Effect.Effect<{ readonly botId: string; readonly chatTitle: string } | null> =>
    botRepository.getChatFacts({ threadId }).pipe(
      Effect.map((facts) =>
        Option.isSome(facts) &&
        !facts.value.groupRelay &&
        !facts.value.taskChat &&
        !facts.value.routineChat &&
        (expectedBotId === null || facts.value.botId === expectedBotId)
          ? { botId: facts.value.botId, chatTitle: facts.value.title }
          : null,
      ),
      Effect.orElseSucceed(() => null),
    );

  /**
   * One notification for a request in a plain bot chat: an approval or a
   * question arriving on the event stream, or (via notifyTask) a sign-in or
   * secret request parking the chat's task. Deduped per request by the outbox
   * key, suppressed while the chat is open and visible, and dropped for a
   * muted bot, exactly as a reply is.
   */
  const notifyChatNeedsInput = (input: {
    readonly eventId: string;
    readonly kind: ChatNeedsInputKind;
    readonly botId: string | null;
    readonly threadId: ThreadId;
    readonly detail: string;
    /** The request the tap should land on, or null when it has no id of its own. */
    readonly requestId: string | null;
  }) =>
    Effect.gen(function* () {
      const preferences = yield* readPreferences;
      if (!preferences[PREFERENCE_FOR.chat_needs_input]) return;
      const chat = yield* plainChat(input.threadId, input.botId);
      if (chat === null) return;
      const bot = yield* botRepository.getBotById({
        botId: chat.botId as PersonalBot["botId"],
      });
      yield* deliver(
        input.eventId,
        chatNeedsInputPushPayload({
          kind: input.kind,
          botId: chat.botId,
          bot: botIdentity(bot),
          threadId: input.threadId,
          chatTitle: chat.chatTitle,
          detail: input.detail,
          requestId: input.requestId,
        }),
        {
          bot,
          viewing: {
            threadId: input.threadId,
            quietPath: chatPath(chat.botId, input.threadId),
          },
          phone: {
            kind: input.kind,
            botId: chat.botId,
            threadId: input.threadId,
            requestId: input.requestId,
          },
        },
      );
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("personal notifications could not queue a chat request", {
              eventId: input.eventId,
              threadId: input.threadId,
              cause: Cause.pretty(cause),
            }),
      ),
    );

  const notifyTask: PersonalPushService["Service"]["notifyTask"] = (task) =>
    Effect.gen(function* () {
      const kind = pushEventForTask(task);
      if (kind === null) return;
      // pushEventForTask only ever returns the four task kinds; chat_needs_input
      // is built by notifyChatNeedsInput and never rides this path.
      if (kind === "chat_needs_input") return;
      const preferences = yield* readPreferences;
      if (!preferences[PREFERENCE_FOR[kind]]) return;
      // One event per transition: a replayed or re-published upsert dedupes.
      const eventId = `task:${task.taskId}:${task.status}:${DateTime.formatIso(task.updatedAt)}`;
      // A routine run's notify mode and what its bot said with notify_user
      // (migration 098) can silence a COMPLETED run; failures and "needs you"
      // always go on to mute and quiet hours below.
      const verdict = taskNotifyVerdict(task.status, yield* readTaskNotifyState(task.taskId));
      if (verdict._tag === "Skip") {
        yield* Effect.logInfo("personal notification path", { eventId, path: verdict.path });
        return;
      }
      const bot = yield* botRepository.getBotById({ botId: task.botId });
      // A sign-in or secret request in the owner's own chat with the bot parks
      // the turn's caller task, and the chat's own notification names the
      // request and opens the chat - better than the task's title and page.
      // The task's own chats keep the task notification unchanged.
      if (
        kind === "task_needs_input" &&
        task.status === "waiting_for_user" &&
        task.threadId !== null
      ) {
        const chat = yield* plainChat(task.threadId, task.botId);
        const request = chat === null ? null : yield* pendingChatRequest(task.threadId);
        if (chat !== null && request !== null) {
          yield* deliver(
            eventId,
            chatNeedsInputPushPayload({
              kind: request.kind,
              botId: task.botId,
              bot: botIdentity(bot),
              threadId: task.threadId,
              chatTitle: chat.chatTitle,
              detail: request.detail,
              requestId: request.requestId,
            }),
            {
              bot,
              viewing: {
                threadId: task.threadId,
                quietPath: chatPath(task.botId, task.threadId),
              },
              phone: {
                kind: request.kind,
                botId: task.botId,
                threadId: task.threadId,
                requestId: request.requestId,
              },
            },
          );
          return;
        }
      }
      const quiet = updatesQuietHoursVerdict(
        task,
        kind === "chat_reply" ? "task_completed" : kind,
        DateTime.toEpochMillis(yield* DateTime.now),
      );
      if (quiet._tag === "Drop") {
        yield* Effect.logInfo("personal notification path", { eventId, path: "quiet-hours" });
        return;
      }
      // Someone reading the task's own chat sees it happen: their page
      // confirms that quietly instead of showing a banner (see deliver).
      // Tasks with no chat of their own (and provider alerts) always notify.
      yield* deliver(eventId, pushPayloadForTask(kind, task, botIdentity(bot), verdict.body), {
        bot,
        deferPushUntilMs: quiet._tag === "DeferUntil" ? quiet.atMs : undefined,
        viewing:
          task.threadId === null
            ? undefined
            : { threadId: task.threadId, quietPath: chatPath(task.botId, task.threadId) },
        phone:
          task.threadId === null || quiet._tag === "DeferUntil"
            ? undefined
            : {
                kind: phoneKindForTask(kind),
                botId: task.botId,
                threadId: task.threadId,
                requestId: null,
              },
      });
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("personal notifications could not queue a task event", {
              taskId: task.taskId,
              cause: Cause.pretty(cause),
            }),
      ),
    );

  /** One bot reply's notification, for its final reply or one it sent mid-turn. */
  const deliverChatReply = Effect.fn("PersonalPushService.deliverChatReply")(function* (input: {
    readonly eventId: string;
    readonly threadId: ThreadId;
    readonly botId: PersonalBotId;
    readonly text: string | undefined;
  }) {
    const preferences = yield* readPreferences;
    if (!preferences[PREFERENCE_FOR.chat_reply]) return;
    const bot = yield* botRepository.getBotById({ botId: input.botId });
    const text = botHidesPreviews(bot) ? undefined : input.text;
    yield* deliver(
      input.eventId,
      chatReplyPushPayload({
        botId: input.botId,
        bot: botIdentity(bot),
        threadId: input.threadId,
      }),
      {
        bot,
        preview: text === undefined ? undefined : replyPreview(text, IN_APP_PREVIEW_CHARS),
        viewing: {
          threadId: input.threadId,
          quietPath: chatPath(input.botId, input.threadId),
        },
        phone: {
          kind: "chat-reply",
          botId: input.botId,
          threadId: input.threadId,
          requestId: null,
          text: text === undefined ? undefined : replyPreview(text, PHONE_PREVIEW_CHARS),
        },
      },
    );
  });

  /**
   * A message the bot sent while it goes on working is a new reply now, not when the turn ends.
   * In a chat a task drives (a routine's too) it alerts only when the owner wrote there last:
   * a run nobody is talking to keeps to its own one notification.
   */
  const notifySentMessage: PersonalPushService["Service"]["notifySentMessage"] = (input) =>
    Effect.gen(function* () {
      const link = yield* botRepository.getThreadLink({ threadId: input.threadId });
      if (Option.isNone(link)) return;
      if (Option.isSome(tasks) && (yield* tasks.value.ownsThreadTurn(input.threadId))) {
        const asked = Option.isNone(engine)
          ? Option.none()
          : yield* engine.value.latestUserMessage({ threadId: input.threadId });
        if (Option.isNone(asked) || !isOwnerMessageId(asked.value.id)) return;
      }
      yield* deliverChatReply({
        eventId: `chat-sent:${input.messageId}`,
        threadId: input.threadId,
        botId: link.value.botId,
        text: input.text,
      });
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("personal notifications could not queue a sent message", {
              threadId: input.threadId,
              cause: Cause.pretty(cause),
            }),
      ),
    );

  /**
   * A bot ended its turn in a chat. The turn is the signal: a question asked
   * in prose is not reliably detectable, so any reply that lands while the
   * user is elsewhere notifies.
   *
   * One buzz per turn, decided by four guards in this order:
   *  1. the chat is open and visible on some connection - the user is already
   *     reading it, so nothing is queued;
   *  2. the thread is not a personal bot's - project and dev threads never
   *     notify here;
   *  3. a task attempt drives (or just drove) this turn - the task stream
   *     already earns the more specific notification for it: "needs you" when
   *     the turn parked on a secret request or browser help, "finished" or
   *     "hit a problem" when it ended. A delegation to another bot is this
   *     case too: the delegating bot's MCP call opens a caller task, so the
   *     hand-off is silent here and the user hears about it once, when the
   *     work it started is done;
   *  4. the preference is off.
   * The outbox key is thread plus the session stamp the turn ended on, so a
   * replayed event cannot buzz twice for one turn.
   */
  const notifyChatReply: PersonalPushService["Service"]["notifyChatReply"] = (input) =>
    Effect.gen(function* () {
      // A group member's reply lands in its private provider thread and is
      // mirrored into the group. It never notifies on its own: the group
      // buzzes once, when its whole turn ends (notifyGroupRound).
      const groupThreads = yield* sql<GroupThreadForMemberRow>`
        SELECT g.thread_id AS "threadId"
        FROM personal_group_members m
        JOIN personal_groups g ON g.group_id = m.group_id
        WHERE m.thread_id = ${input.threadId}
          AND g.deleted_at IS NULL
        LIMIT 1
      `;
      if (groupThreads[0] !== undefined) {
        yield* Effect.logDebug("personal notification held back: a group member's reply", {
          threadId: input.threadId,
          groupThreadId: groupThreads[0].threadId,
        });
        return;
      }
      const link = yield* botRepository.getThreadLink({ threadId: input.threadId });
      if (Option.isNone(link)) return;
      if (Option.isSome(tasks) && (yield* tasks.value.ownsThreadTurn(input.threadId))) {
        yield* Effect.logDebug("personal notification held back: a task owns this turn", {
          threadId: input.threadId,
        });
        return;
      }
      // Detached background work (e.g. an Antigravity command or awaited shell)
      // will wake the bot again for its real final reply: do not buzz early.
      const backgroundWorking =
        input.waitingOnBackground === true ||
        (Option.isSome(engine) &&
          Option.match(
            yield* engine.value
              .getThread(input.threadId)
              .pipe(Effect.orElseSucceed(() => Option.none())),
            {
              onNone: () => false,
              onSome: (thread) => thread.backgroundLiveness === "working",
            },
          ));
      if (backgroundWorking) {
        yield* Effect.logDebug("personal notification held back: background work still running", {
          threadId: input.threadId,
        });
        return;
      }
      const reply = yield* latestReply(input.threadId);
      if (reply !== undefined && (yield* alreadySent(input.threadId, reply))) {
        yield* Effect.logDebug("personal notification held back: the reply was sent mid-turn", {
          threadId: input.threadId,
        });
        return;
      }
      yield* deliverChatReply({
        eventId: `chat-reply:${input.threadId}:${input.turnEndedAt}`,
        threadId: input.threadId,
        botId: link.value.botId,
        text: reply?.text,
      });
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("personal notifications could not queue a chat reply", {
              threadId: input.threadId,
              cause: Cause.pretty(cause),
            }),
      ),
    );

  /**
   * A chat turn that failed, to start or midway, with nothing retrying it.
   * Same holds as a reply (group members, task-driven turns); it rides the
   * "hit a problem" preference, like a failed task.
   */
  const notifyChatFailure = (input: {
    readonly threadId: ThreadId;
    readonly failedAt: string;
    readonly reason: string | null;
  }) =>
    Effect.gen(function* () {
      const groupThreads = yield* sql<GroupThreadForMemberRow>`
        SELECT g.thread_id AS "threadId"
        FROM personal_group_members m
        JOIN personal_groups g ON g.group_id = m.group_id
        WHERE m.thread_id = ${input.threadId}
          AND g.deleted_at IS NULL
        LIMIT 1
      `;
      if (groupThreads[0] !== undefined) return;
      const link = yield* botRepository.getThreadLink({ threadId: input.threadId });
      if (Option.isNone(link)) return;
      if (Option.isSome(tasks) && (yield* tasks.value.ownsThreadTurn(input.threadId))) return;
      const preferences = yield* readPreferences;
      if (!preferences[PREFERENCE_FOR.task_failed]) return;
      const bot = yield* botRepository.getBotById({ botId: link.value.botId });
      yield* deliver(
        `chat-failed:${input.threadId}:${input.failedAt}`,
        chatFailurePushPayload({
          botId: link.value.botId,
          bot: botIdentity(bot),
          threadId: input.threadId,
          reason: input.reason,
        }),
        {
          bot,
          viewing: {
            threadId: input.threadId,
            quietPath: chatPath(link.value.botId, input.threadId),
          },
          phone: {
            kind: "failure",
            botId: link.value.botId,
            threadId: input.threadId,
            requestId: null,
          },
        },
      );
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("personal notifications could not queue a chat failure", {
              threadId: input.threadId,
              cause: Cause.pretty(cause),
            }),
      ),
    );

  const notifyGroupRound: PersonalPushService["Service"]["notifyGroupRound"] = (round) =>
    Effect.gen(function* () {
      if (!GROUP_ROUND_NOTIFY_STATUSES.has(round.status)) return;
      const rows = yield* sql<GroupForRoundRow>`
        SELECT
          g.name AS "name",
          g.thread_id AS "threadId",
          EXISTS (
            SELECT 1 FROM personal_group_messages msg
            WHERE msg.round_id = ${round.roundId}
              AND msg.message_id LIKE '%-verdict'
          ) AS "hasVerdict"
        FROM personal_groups g
        WHERE g.group_id = ${round.groupId}
          AND g.deleted_at IS NULL
        LIMIT 1
      `;
      const group = rows[0];
      if (group === undefined) return;
      const preferences = yield* readPreferences;
      if (!preferences[PREFERENCE_FOR.chat_reply]) return;
      // A round is re-published on later writes; spoken.length separates one
      // Continue cycle's pause from the next while keeping replays silent.
      const eventId = `group-round:${round.roundId}:${round.status}:${String(round.spoken.length)}`;
      const groupPayload = groupRoundPushPayload({
        groupId: round.groupId,
        groupName: group.name,
        status: round.status,
        hasVerdict: Number(group.hasVerdict) === 1,
      });
      yield* deliver(eventId, groupPayload, {
        viewing: { threadId: group.threadId, quietPath: groupPayload.url },
      });
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("personal notifications could not queue a group round", {
              roundId: round.roundId,
              cause: Cause.pretty(cause),
            }),
      ),
    );

  /**
   * The port reports a turn end as one edge event, so a session that starts or
   * is re-attached cannot be mistaken for a reply. `Failed` carries the retry
   * wait: our own settled retry and the provider's rate limit are not
   * "hit a problem", so they stay silent.
   *
   * A failure waits CHAT_FAILURE_SETTLE_MS in `pendingFailures` (keyed by
   * thread, valued by its session's updatedAt); any later session change for
   * the thread (a retry, a new turn) drops it.
   */
  const pendingFailures = new Map<string, string>();

  const ingestDomainEvent: PersonalPushService["Service"]["ingestDomainEvent"] = (event) => {
    if (event._tag === "ActivityAppended") {
      // The filter runs before anything reads: most events here are tool
      // steps and reasoning notes, and they must not cost a lookup.
      const activity = event.activity;
      if (activity.kind !== "approval.requested" && activity.kind !== "user-input.requested") {
        return Effect.void;
      }
      const payload = (
        typeof activity.payload === "object" && activity.payload !== null ? activity.payload : {}
      ) as Record<string, unknown>;
      // The provider's request id dedupes a re-emitted request; the activity
      // id is unique on its own when a provider gives none. Only the
      // provider's own id names a card in the transcript, so it alone goes
      // into the deep link: the transcript drops a request with no id, and
      // `?request=` for a card that is not there would land nowhere.
      const providerRequestId =
        typeof payload.requestId === "string" && payload.requestId.length > 0
          ? payload.requestId
          : null;
      return notifyChatNeedsInput({
        eventId: `chat-needs:${providerRequestId ?? activity.id}`,
        kind: activity.kind === "approval.requested" ? "approval" : "question",
        botId: null,
        threadId: event.threadId,
        detail:
          activity.kind === "approval.requested"
            ? approvalDetail(payload)
            : firstQuestionText(payload.questions),
        requestId: providerRequestId,
      });
    }
    if (event._tag === "StatusChanged") {
      pendingFailures.delete(event.threadId);
      return Effect.void;
    }
    if (event._tag !== "TurnEnded") return Effect.void;
    const { threadId, session, outcome } = event;
    if (outcome._tag === "Failed") {
      if (
        session.providerRetry?.auto === "pending" ||
        session.providerRetry?.kind === "rate_limited"
      ) {
        return Effect.void;
      }
      const key = session.updatedAt;
      pendingFailures.set(threadId, key);
      return Effect.sleep(CHAT_FAILURE_SETTLE_MS).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            if (pendingFailures.get(threadId) !== key) return Effect.void;
            pendingFailures.delete(threadId);
            return notifyChatFailure({ threadId, failedAt: key, reason: session.lastError });
          }),
        ),
        Effect.forkDetach,
        Effect.asVoid,
      );
    }
    return outcome._tag === "Completed"
      ? notifyChatReply({
          threadId,
          turnEndedAt: session.updatedAt,
          ...(event.waitingOnBackground === true ? { waitingOnBackground: true } : {}),
        })
      : Effect.void;
  };

  // A task that may be stuck is a problem the owner can act on, so it rides
  // the "hit a problem" preference and ignores quiet hours, like a failure.
  // One event per task, attempt and alert, so a replay dedupes in the outbox.
  const notifyTaskStuck = (alert: PersonalTaskService.PersonalTaskStuckAlert) =>
    Effect.gen(function* () {
      const preferences = yield* readPreferences;
      if (!preferences[PREFERENCE_FOR.task_failed]) return;
      const { task } = alert;
      const eventId = `task-stuck:${task.taskId}:${alert.attempt}:${alert.alert}`;
      const bot = yield* botRepository.getBotById({ botId: task.botId });
      yield* deliver(eventId, stuckTaskPushPayload(task, botIdentity(bot), alert.minutes), {
        bot,
        phone:
          task.threadId === null
            ? undefined
            : {
                kind: "failure",
                botId: task.botId,
                threadId: task.threadId,
                requestId: null,
              },
      });
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("personal notifications could not queue a stuck alert", {
              taskId: alert.task.taskId,
              cause: Cause.pretty(cause),
            }),
      ),
    );

  // A broken provider stops every bot on it, so it rides the "hit a problem"
  // preference. One event per instance and version: a re-check that fails
  // again for the same version dedupes in the outbox.
  const notifyProviderBroken: PersonalPushService["Service"]["notifyProviderBroken"] = (input) =>
    Effect.gen(function* () {
      const preferences = yield* readPreferences;
      if (!preferences.taskFailed) return;
      const eventId = `provider-broken:${input.instanceId}:${input.version}`;
      yield* deliver(eventId, providerBrokenPushPayload(input));
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("personal notifications could not queue a provider alert", {
              instanceId: input.instanceId,
              cause: Cause.pretty(cause),
            }),
      ),
    );

  // A laptop that is breaking stops every bot, so it rides the "hit a problem"
  // preference like a failed task, and is never held for quiet hours.
  const notifySystemHealth: PersonalPushService["Service"]["notifySystemHealth"] = (input) =>
    Effect.gen(function* () {
      if (input.fresh.length === 0) return;
      const preferences = yield* readPreferences;
      if (!preferences.taskFailed) return;
      // The phone takes ids of letters, digits and `_.:-` only.
      const which = input.fresh.map((entry) => entry.id).join(".");
      const payload = systemHealthPushPayload(systemHealthPushText(input.fresh));
      yield* deliver(`system-health:${which}:${input.at}`, payload, {
        // A notice from no bot or chat: the phone shows these words and opens the app.
        phone: { kind: "system", botId: "", threadId: "", requestId: null, text: payload.body },
      });
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("personal notifications could not queue a laptop health alert", {
              cause: Cause.pretty(cause),
            }),
      ),
    );

  // A goal step that waits on the owner is a bot needing them, so it rides the
  // "needs your input" switch. The keeper never sends one in quiet hours.
  const notifyGoalWaiting: PersonalPushService["Service"]["notifyGoalWaiting"] = (input) =>
    Effect.gen(function* () {
      const preferences = yield* readPreferences;
      if (!preferences[PREFERENCE_FOR.task_needs_input]) return;
      const { project } = input;
      const bot = yield* botRepository.getBotById({ botId: project.leadBotId });
      const payload = goalWaitingPushPayload(project, input.stepLabel, botIdentity(bot));
      yield* deliver(`goal-waiting:${project.projectId}:${input.since}`, payload, {
        bot,
        // The phone titles it with the lead's name, so the words carry the wait.
        phone: {
          kind: "goal",
          botId: project.leadBotId,
          threadId: project.threadId ?? "",
          requestId: null,
          text: `${payload.title} · ${payload.body}`,
        },
      });
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("personal notifications could not queue a goal reminder", {
              projectId: input.project.projectId,
              cause: Cause.pretty(cause),
            }),
      ),
    );

  // A low prepaid balance stops the bots on that account, so it rides the same
  // "hit a problem" preference. The once-per-spell rule is the caller's (it
  // persists the warned flag), so the event id is per decision: a second drop
  // after a top-up is a new spell and must notify again.
  const notifyDeepSeekBalanceLow: PersonalPushService["Service"]["notifyDeepSeekBalanceLow"] = (
    input,
  ) =>
    Effect.gen(function* () {
      const preferences = yield* readPreferences;
      if (!preferences.taskFailed) return;
      const eventId = `deepseek-balance-low:${input.instanceId}:${input.at}`;
      yield* deliver(eventId, deepSeekBalancePushPayload(input));
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("personal notifications could not queue a balance alert", {
              instanceId: input.instanceId,
              cause: Cause.pretty(cause),
            }),
      ),
    );

  const notifyTeamBotChange: PersonalPushService["Service"]["notifyTeamBotChange"] = (input) =>
    Effect.gen(function* () {
      const lead = yield* botRepository.getBotById({
        botId: input.leadBotId as PersonalBot["botId"],
      });
      yield* deliver(`team-bot:${input.actionId}`, {
        title: input.title,
        body: botHidesPreviews(lead)
          ? HIDDEN_PREVIEW_PUSH_BODY
          : input.body.length > 160
            ? `${input.body.slice(0, 157)}...`
            : input.body,
        url: input.url ?? "/bots/team",
        tag: `team-bot-${input.actionId}`,
        ...avatarFields(botIdentity(lead)),
      });
    }).pipe(storageFailure("team change"));

  const start: PersonalPushService["Service"]["start"] = () =>
    Effect.gen(function* () {
      if (Option.isSome(tasks)) {
        yield* forkParked(Stream.runForEach(tasks.value.changes, notifyTask));
        yield* forkParked(Stream.runForEach(tasks.value.stuckAlerts, notifyTaskStuck));
      }
      if (Option.isSome(engine)) {
        const events = engine.value.events;
        yield* forkParked(Stream.runForEach(events, ingestDomainEvent));
      }
      if (Option.isSome(groups)) {
        yield* forkParked(
          Stream.runForEach(groups.value.changes, (event) =>
            event.type === "round" ? notifyGroupRound(event.round) : Effect.void,
          ),
        );
      }
      yield* forkParked(
        Effect.gen(function* () {
          yield* kick;
          yield* worker.drain;
        }).pipe(
          withStallJob("job:push-sweep"),
          Effect.repeat(Schedule.spaced(SWEEP_INTERVAL)),
          Effect.asVoid,
        ),
      );
    });

  const sentSince: PersonalPushService["Service"]["sentSince"] = (input) =>
    Effect.gen(function* () {
      const devices = yield* sql<{ readonly subscriptionId: string }>`
        SELECT subscription_id AS "subscriptionId"
        FROM personal_push_subscriptions WHERE endpoint = ${input.endpoint}
      `;
      const device = devices[0];
      if (device === undefined) return { known: false, pushes: [] };
      const rows = yield* sql<{ readonly payloadJson: string; readonly sentAt: string }>`
        SELECT payload_json AS "payloadJson", updated_at AS "sentAt"
        FROM personal_notification_outbox
        WHERE subscription_id = ${device.subscriptionId} AND status = 'sent'
          AND updated_at >= ${input.since}
        ORDER BY updated_at ASC
        LIMIT ${SENT_SINCE_MAX}
      `;
      return {
        known: true,
        pushes: rows.flatMap((row) => {
          const url = storedPayloadUrl(row.payloadJson);
          return url === null ? [] : [{ url, sentAt: row.sentAt }];
        }),
      };
    }).pipe(storageFailure("history"));

  const asRead =
    <A extends ReadonlyArray<unknown>, X, E, R>(fn: (...args: A) => Effect.Effect<X, E, R>) =>
    (...args: A): Effect.Effect<X, E, R> =>
      readOnly(fn(...args));

  return {
    publicKey,
    getSettings,
    subscribe,
    unsubscribe,
    test,
    registerFcm,
    unregisterFcm,
    followSession,
    setPreferences,
    notifyTask,
    notifyChatReply,
    notifySentMessage,
    notifyGroupRound,
    ingestDomainEvent,
    reportViewing,
    dropConnection,
    reportForeground,
    inApp,
    ackInApp,
    notifyProviderBroken,
    notifyDeepSeekBalanceLow,
    notifySystemHealth,
    notifyGoalWaiting,
    notifyTeamBotChange,
    sentSince: asRead(sentSince),
    sweep: kick,
    drain: worker.drain,
    start,
  } satisfies PersonalPushService["Service"];
});

export const layer = Layer.effect(PersonalPushService, make);
