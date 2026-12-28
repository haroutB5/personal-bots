// oxlint-disable effecttsgo/global-date-in-effect -- result timestamps and filesystem mtimes use the host wall clock.
/**
 * Release-landed wake-up: tells the chat that asked for an hbots release how
 * it went, the moment the release waiter knows.
 *
 * The waiter that activates a release (backup, restart.ps1, smoke.ps1, and a
 * rollback when the smoke fails) runs outside the server and restarts it, so
 * it cannot call a tool. When it finishes it runs
 * `scripts/personal/notify-release.ps1 -ThreadId <chat>`, which writes one
 * JSON notice into `<baseDir>/personal/release-notices/`. This service reads
 * that folder at startup and every few seconds, and posts each notice as one
 * turn in the named bot chat: the requesting bot (the CTO) wakes up with the
 * version, smoke result, rollback status and log path, and carries on (QA)
 * without guessing a timer.
 *
 * Exactly one post per notice: the file is moved out of the inbox before the
 * turn is dispatched, so a crash or a second sweep can never post it twice
 * (a crash in between loses the post, and the log says so). A notice with no
 * thread id, an unreadable one, or one naming a chat that is not a bot chat is
 * moved to `rejected/` and posts nothing.
 *
 * A notice never brings back an archived chat (1.66.8). When the chat it names
 * is archived or deleted, it goes to the same bot's open chat with the same
 * title (else its most recently active open chat; a new chat only when the bot
 * has none open), and the archived chat keeps its place and its name
 * (`resolveDeliveryThread`). The log line says which chat took it.
 *
 * The same sweep wakes the chats that were refused a heavy job or a wait while
 * the release was armed (releaseWakeups.ts).
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  ComposerContextId,
  MessageId,
  PERSONAL_CHAT_NOTICE_CONTEXT_KIND,
  ThreadId,
  type OrchestrationMessageContext,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../../config.ts";
import { forkParked } from "../../serverActivation.ts";
import { resolveDeliveryThread } from "../automaticDelivery.ts";
import { botModelSelectionForThread } from "../botModelSelection.ts";
import * as PersonalEngine from "../engine/PersonalEngine.ts";
import * as PersonalBotRepository from "../PersonalBotRepository.ts";
import { personalSchedulersOff } from "../schedulersSwitch.ts";
import * as PersonalBotService from "../PersonalBotService.ts";
import { withStallJob } from "../../observability/stallJobs.ts";
import { announceReleaseWaker } from "./releaseWaiters.ts";
import { makeReleaseWakeups, type PostNotice } from "./releaseWakeups.ts";

export const RELEASE_NOTICE_DIR = "release-notices";
export const RELEASE_NOTICE_SWEEP_MS = 5_000;
export const RELEASE_NOTICE_MESSAGE_ID_PREFIX = "personal-notice-release-";
/** A notice file is a few hundred bytes; anything this big is not one. */
const NOTICE_MAX_BYTES = 16_384;
const DETAIL_MAX_CHARS = 2_000;

const ExitCode = Schema.NullOr(Schema.Number);
const Text = Schema.NullOr(Schema.String);

export const ReleaseNotice = Schema.Struct({
  threadId: Schema.optional(Text),
  version: Schema.String,
  release: Schema.String,
  /**
   * live: activated and smoke passed. rolled_back: the smoke failed and the
   * previous release is back and passed its smoke. rollback_failed: the smoke
   * failed and so did the rollback. failed: stopped before activating.
   * The async tier runs the slower checks after a release is live:
   * async_failed: one failed twice and the release stayed (it had a newer
   * release behind it, or rollback was not allowed). async_rolled_back: it
   * failed twice and the previous release is back and passed its smoke.
   * async_rollback_failed: it failed twice and so did the rollback.
   */
  outcome: Schema.Literals([
    "live",
    "rolled_back",
    "rollback_failed",
    "failed",
    "waiting",
    "async_failed",
    "async_rolled_back",
    "async_rollback_failed",
  ]),
  smokeExit: Schema.optional(ExitCode),
  rollbackRelease: Schema.optional(Text),
  rollbackExit: Schema.optional(ExitCode),
  rollbackSmokeExit: Schema.optional(ExitCode),
  logPath: Schema.optional(Text),
  detail: Schema.optional(Text),
  writtenAt: Schema.optional(Text),
});
export type ReleaseNotice = typeof ReleaseNotice.Type;

const decodeReleaseNotice = Schema.decodeUnknownOption(Schema.fromJsonString(ReleaseNotice));

/**
 * The daily upstream sync job's report (`scripts/personal/linux/hbots-upstream-sync`,
 * 15 Dec 2026). It is not a release: it has no version or release sha, the
 * job never installs, restarts or arms anything, and its text never says
 * "re-arm". ready: a candidate is staged with green gates and a rehearsal and
 * waits for Harout's ship OK. held: items need a decision or an engineering
 * fix. conflicts: the merge needs a person or bot. red: the sync branch
 * failed its gates or rehearsal. error: the job stopped before a result.
 * The job writes it only when the live server's bundle carries the kind name
 * (older servers would reject it), so keep the literal "upstream_sync".
 */
export const UPSTREAM_SYNC_NOTICE_KIND = "upstream_sync";
export const UpstreamSyncNotice = Schema.Struct({
  kind: Schema.Literal(UPSTREAM_SYNC_NOTICE_KIND),
  threadId: Schema.optional(Text),
  nightly: Schema.String,
  outcome: Schema.Literals(["ready", "held", "conflicts", "red", "error"]),
  headline: Schema.String,
  items: Schema.optional(Schema.Array(Schema.String)),
  candidateVersion: Schema.optional(Text),
  reportPath: Schema.optional(Text),
  writtenAt: Schema.optional(Text),
});
export type UpstreamSyncNotice = typeof UpstreamSyncNotice.Type;

const decodeSyncNotice = Schema.decodeUnknownOption(Schema.fromJsonString(UpstreamSyncNotice));

export type InboxNotice = ReleaseNotice | UpstreamSyncNotice;

const isSyncNotice = (notice: InboxNotice): notice is UpstreamSyncNotice =>
  "kind" in notice && notice.kind === UPSTREAM_SYNC_NOTICE_KIND;

const decodeNotice = (text: string): Option.Option<InboxNotice> => {
  const release = decodeReleaseNotice(text);
  return Option.isSome(release) ? release : decodeSyncNotice(text);
};

const SYNC_HEADLINE_MAX_CHARS = 300;
const SYNC_ITEM_MAX_CHARS = 240;
const SYNC_ITEMS_SHOWN = 12;

const oneLine = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/**
 * The sync report turn. The headline comes first: the chat row shows the
 * first line (old phones too, which only know the release-landed marker).
 * No line may start with "Release ", which the row label would pick instead.
 */
export function upstreamSyncNoticeText(notice: UpstreamSyncNotice): string {
  const items = (notice.items ?? [])
    .map((item) => oneLine(item, SYNC_ITEM_MAX_CHARS))
    .filter((item) => item.length > 0);
  const shown = items.slice(0, SYNC_ITEMS_SHOWN);
  const candidate = (notice.candidateVersion ?? "").trim();
  const next =
    notice.outcome === "ready"
      ? `A candidate${candidate.length > 0 ? ` (hbots ${candidate})` : ""} is staged with green gates and a migration rehearsal. Shipping it needs Harout's OK; nothing is armed.`
      : notice.outcome === "held"
        ? "Nothing was merged. The held items need a decision or an engineering fix first."
        : notice.outcome === "conflicts"
          ? "Nothing was merged. The conflicts need a merge by hand or by a bot on the sync branch, then the job's --resume."
          : notice.outcome === "red"
            ? "The sync branch failed its gates or its rehearsal. Nothing ships; see the report."
            : "The job stopped on an error before a result. See the report and its log.";
  const headline = oneLine(notice.headline, SYNC_HEADLINE_MAX_CHARS).replace(
    /^Release /,
    "Upstream ",
  );
  return [
    headline.length > 0
      ? headline
      : `Upstream sync: nightly ${oneLine(notice.nightly, 60)} ${notice.outcome}.`,
    "Upstream sync report from the app's daily sync job (the user did not type this). The job never installs, restarts or arms anything.",
    ...shown.map((item) => `- ${item}`),
    items.length > shown.length ? `- and ${items.length - shown.length} more in the report` : "",
    notice.reportPath ? `Report: ${notice.reportPath}` : "",
    next,
  ]
    .filter((line) => line.length > 0)
    .join("\n");
}

const exitText = (code: number | null | undefined) =>
  code === null || code === undefined ? "not run" : `exit ${code}`;

/** The turn the requesting bot reads. Plain, and says what to do next. */
export function releaseNoticeText(notice: ReleaseNotice): string {
  const name = `hbots ${notice.version} (release ${notice.release})`;
  const rollbackTo = notice.rollbackRelease ?? "the previous release";
  const head =
    notice.outcome === "waiting"
      ? `Release waiting: ${name} is still waiting for idle.`
      : notice.outcome === "live"
        ? `Release landed: ${name} is live. Smoke ${exitText(notice.smokeExit)}. No rollback.`
        : notice.outcome === "rolled_back"
          ? `Release failed: ${name} failed its smoke (${exitText(notice.smokeExit)}) and was rolled back to ${rollbackTo}: rollback ${exitText(notice.rollbackExit)}, rollback smoke ${exitText(notice.rollbackSmokeExit)}.`
          : notice.outcome === "rollback_failed"
            ? `Release failed and the rollback failed too: ${name} smoke ${exitText(notice.smokeExit)}; rollback to ${rollbackTo} ${exitText(notice.rollbackExit)}, rollback smoke ${exitText(notice.rollbackSmokeExit)}. The server may be down or on the wrong release.`
            : notice.outcome === "async_failed"
              ? `Post-release checks failed: ${name} is live, but a check that runs after the release failed twice. It was not rolled back.`
              : notice.outcome === "async_rolled_back"
                ? `Post-release checks failed: ${name} failed a check that runs after the release twice and was rolled back to ${rollbackTo}: rollback ${exitText(notice.rollbackExit)}, rollback smoke ${exitText(notice.rollbackSmokeExit)}.`
                : notice.outcome === "async_rollback_failed"
                  ? `Post-release checks failed and the rollback failed too: ${name}; rollback to ${rollbackTo} ${exitText(notice.rollbackExit)}, rollback smoke ${exitText(notice.rollbackSmokeExit)}. The server may be down or on the wrong release.`
                  : `Release not activated: ${name} stopped before the restart. Nothing changed on the live server.`;
  const next =
    notice.outcome === "waiting"
      ? "Check the blockers and the log; the waiter is still running."
      : notice.outcome === "live"
        ? "Confirm the live release. No QA recheck is needed."
        : notice.outcome === "rollback_failed" || notice.outcome === "async_rollback_failed"
          ? "Check status.ps1 and the log now and tell Harout plainly."
          : notice.outcome === "async_failed"
            ? "Read the async log, fix the cause and ship the fix in the next release."
            : "Read the log, fix the cause and re-arm.";
  const detail = (notice.detail ?? "").trim();
  return [
    "Release notice from the app's release waiter (the user did not type this).",
    head,
    detail.length > 0 ? `Detail: ${detail.slice(0, DETAIL_MAX_CHARS)}` : "",
    notice.logPath ? `Log: ${notice.logPath}` : "",
    next,
  ]
    .filter((line) => line.length > 0)
    .join("\n");
}

// Both kinds use the release-landed marker: a new marker would be a new
// member of a closed list that installed phones decode (phone-compat).
const noticeContextFor = (provider: string): OrchestrationMessageContext => ({
  version: 1,
  records: [
    {
      version: 1,
      contextId: ComposerContextId.make(PERSONAL_CHAT_NOTICE_CONTEXT_KIND),
      label: "Chat notice",
      kind: PERSONAL_CHAT_NOTICE_CONTEXT_KIND,
      payload: { notice: "release-landed", provider },
    },
  ],
});
const noticeContext = noticeContextFor("Release");
const syncNoticeContext = noticeContextFor("Upstream sync");

/** The release is over for the chat that asked for it; "waiting" and the async checks are not that. */
const FINAL_OUTCOMES: ReadonlySet<string> = new Set([
  "live",
  "rolled_back",
  "rollback_failed",
  "failed",
]);

/** File name without `.json`, reduced to what a message id may carry. */
const noticeIdOf = (fileName: string) =>
  fileName
    .slice(0, -".json".length)
    .replace(/[^A-Za-z0-9_-]/g, "-")
    .slice(0, 80);

export type ReleaseNoticeOutcome =
  | { readonly status: "posted"; readonly threadId: ThreadId }
  | { readonly status: "rejected"; readonly reason: string };

export class PersonalReleaseNotices extends Context.Service<
  PersonalReleaseNotices,
  {
    /** Sweeps the inbox at startup and every 5 seconds. Park-aware. */
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    /** One sweep: every notice in the inbox, oldest name first, then the chats a release held up. */
    readonly sweep: Effect.Effect<ReadonlyArray<ReleaseNoticeOutcome>>;
  }
>()("t3/personal/releaseNotices/PersonalReleaseNoticeService/PersonalReleaseNotices") {}

const errorCode = (cause: unknown) => String((cause as { readonly code?: string }).code ?? cause);

export const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const engine = yield* PersonalEngine.PersonalEngine;
  const bots = yield* PersonalBotRepository.PersonalBotRepository;
  const botService = yield* PersonalBotService.PersonalBotService;
  const inbox = NodePath.join(config.baseDir, "personal", RELEASE_NOTICE_DIR);
  const lock = yield* Semaphore.make(1);
  const wakeups = yield* makeReleaseWakeups;

  /** Starts one turn with a notice; the chat is open (or new), so there is nothing to unarchive. */
  const post = Effect.fn("PersonalReleaseNotices.post")(function* (input: {
    readonly threadId: ThreadId;
    readonly id: string;
    readonly text: string;
    readonly context?: OrchestrationMessageContext;
  }) {
    const shell = yield* engine
      .getThread(input.threadId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    const modelSelection = yield* botModelSelectionForThread(
      bots,
      input.threadId,
      Option.getOrUndefined(shell)?.modelSelection,
    );
    yield* engine.send({
      threadId: input.threadId,
      messageId: MessageId.make(`${RELEASE_NOTICE_MESSAGE_ID_PREFIX}${input.id}`),
      text: input.text,
      attachments: [],
      context: input.context ?? noticeContext,
      mode: "start",
      ...(modelSelection !== undefined ? { modelSelection } : {}),
    });
  });

  /** Moves a notice out of the inbox; null when it moved. */
  const moveTo = (fileName: string, folder: "posted" | "rejected") =>
    Effect.promise(async () => {
      try {
        await NodeFSP.mkdir(NodePath.join(inbox, folder), { recursive: true });
        await NodeFSP.rename(
          NodePath.join(inbox, fileName),
          NodePath.join(inbox, folder, fileName),
        );
        return null;
      } catch (cause) {
        return errorCode(cause);
      }
    });

  const reject = (fileName: string, reason: string) =>
    Effect.gen(function* () {
      yield* moveTo(fileName, "rejected");
      yield* Effect.logWarning("release notice not posted", { file: fileName, reason });
      return { status: "rejected", reason } as const;
    });

  const handle = (fileName: string) =>
    Effect.gen(function* () {
      const path = NodePath.join(inbox, fileName);
      const text = yield* Effect.promise(() =>
        NodeFSP.stat(path).then(
          (stat) => (stat.size > NOTICE_MAX_BYTES ? null : NodeFSP.readFile(path, "utf8")),
          () => null,
        ),
      );
      if (text === null) return yield* reject(fileName, "unreadable or too large");
      const decoded = decodeNotice(text.replace(/^﻿/, ""));
      if (Option.isNone(decoded)) return yield* reject(fileName, "not a release or sync notice");
      const notice = decoded.value;
      const rawThreadId = (notice.threadId ?? "").trim();
      if (rawThreadId.length === 0) return yield* reject(fileName, "no thread id");
      const requestedThreadId = ThreadId.make(rawThreadId);
      // Only a bot chat: the inbox is local, but it still never reaches an
      // ordinary T3 thread or a chat nobody can trace to a bot.
      const target = yield* resolveDeliveryThread(
        { repository: bots, threads: engine },
        requestedThreadId,
      );
      if (target.kind === "unknown") {
        return yield* reject(fileName, `thread ${rawThreadId} is not a bot chat`);
      }
      if (target.kind === "open") {
        const gone = yield* engine
          .getThread(requestedThreadId)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        if (Option.isNone(gone)) {
          return yield* reject(fileName, `thread ${rawThreadId} is not a bot chat`);
        }
      }
      // Out of the inbox first: a second sweep or a restart never posts it again.
      const moved = yield* moveTo(fileName, "posted");
      if (moved !== null) {
        yield* Effect.logWarning("release notice could not be claimed; will retry", {
          file: fileName,
          reason: moved,
        });
        return { status: "rejected", reason: `claim failed (${moved})` } as const;
      }
      const noticeId = noticeIdOf(fileName);
      // The bot has no open chat at all: the one chat made for it, named like
      // the one it replaces.
      const threadId =
        target.kind === "new-chat"
          ? yield* botService
              .createThread({
                botId: target.botId,
                threadId: ThreadId.make(NodeCrypto.randomUUID()),
                ...(target.title !== null ? { title: target.title } : {}),
              })
              .pipe(Effect.map((created) => created.threadId))
          : target.threadId;
      if (target.kind === "redirect") {
        yield* Effect.logInfo("release notice sent to the bot's open chat instead", {
          file: fileName,
          requestedThreadId,
          threadId,
          reason: target.reason,
        });
      } else if (target.kind === "new-chat") {
        yield* Effect.logInfo("release notice sent to a new chat: the bot has none open", {
          file: fileName,
          requestedThreadId,
          threadId,
        });
      }
      // Work this chat was refused while the release was armed: one message says both.
      const refused =
        !isSyncNotice(notice) && FINAL_OUTCOMES.has(notice.outcome)
          ? yield* wakeups.takeFor(threadId)
          : null;
      yield* post({
        threadId,
        id: noticeId,
        text: isSyncNotice(notice)
          ? upstreamSyncNoticeText(notice)
          : [releaseNoticeText(notice), ...(refused?.lines ?? [])].join("\n"),
        context: isSyncNotice(notice) ? syncNoticeContext : noticeContext,
      });
      if (refused !== null) yield* refused.settle;
      yield* Effect.logInfo("release notice posted", {
        file: fileName,
        threadId,
        ...(isSyncNotice(notice)
          ? { kind: notice.kind, nightly: notice.nightly }
          : { version: notice.version }),
        outcome: notice.outcome,
      });
      return { status: "posted", threadId } as const;
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("release notice failed", {
              file: fileName,
              cause: Cause.pretty(cause),
            }).pipe(Effect.as({ status: "rejected", reason: "post failed" } as const)),
      ),
    );

  // A restored test copy (T3CODE_PERSONAL_SCHEDULERS=off): pending notices stay in the inbox.
  const schedulersOff = personalSchedulersOff();

  // The installed Linux runner records desktop alerts in its result file. Older
  // servers ignore them; this consumer starts only with the next server release.
  let nextWaitingScan = 0;
  const queueWaitingAlerts = Effect.promise(async () => {
    if (Date.now() < nextWaitingScan) return;
    nextWaitingScan = Date.now() + 30_000;
    const runDir = NodePath.join(
      NodePath.basename(config.baseDir) === "dev"
        ? NodePath.dirname(config.baseDir)
        : config.baseDir,
      "run",
    );
    const files = await NodeFSP.readdir(runDir).catch(() => [] as string[]);
    for (const file of files) {
      if (!/^restart-\d+\.\d+\.\d+-result\.json$/.test(file)) continue;
      try {
        const source = NodePath.join(runDir, file);
        const stat = await NodeFSP.stat(source);
        if (stat.size > 1_000_000 || Date.now() - stat.mtimeMs > 90_000) continue;
        const result: unknown = JSON.parse(await NodeFSP.readFile(source, "utf8"));
        if (typeof result !== "object" || result === null) continue;
        const r = result as Record<string, unknown>;
        const a = r.waitingAlert;
        if (
          r.status !== "waiting_for_idle" ||
          r.mode !== "run" ||
          r.runner !== "hbots-release.mjs (linux)" ||
          typeof r.notifyThread !== "string" ||
          typeof r.version !== "string" ||
          typeof r.release !== "string" ||
          typeof r.runnerPid !== "number" ||
          typeof r.updatedAt !== "string" ||
          !Number.isFinite(Date.parse(r.updatedAt)) ||
          Date.now() - Date.parse(r.updatedAt) > 90_000 ||
          Date.parse(r.updatedAt) > Date.now() + 5_000 ||
          typeof a !== "object" ||
          a === null
        )
          continue;
        const alert = a as Record<string, unknown>;
        if (
          (alert.minutes !== 20 && alert.minutes !== 60) ||
          typeof alert.text !== "string" ||
          typeof alert.at !== "string" ||
          !Number.isFinite(Date.parse(alert.at))
        )
          continue;
        // The runner delivered this alert into the inbox itself (1.66.99): the
        // durable file is already there, so a second one would double-post.
        if (typeof alert.noticeFile === "string") continue;
        const id = `waiting-${r.runnerPid}-${alert.minutes}-${Date.parse(alert.at)}`;
        const name = `${id}.json`;
        const exists = async (p: string) =>
          NodeFSP.access(p).then(
            () => true,
            () => false,
          );
        if (
          (await exists(NodePath.join(inbox, "posted", name))) ||
          (await exists(NodePath.join(inbox, "rejected", name)))
        )
          continue;
        await NodeFSP.mkdir(inbox, { recursive: true });
        await NodeFSP.writeFile(
          NodePath.join(inbox, name),
          JSON.stringify({
            threadId: r.notifyThread,
            version: r.version,
            release: r.release,
            outcome: "waiting",
            detail: alert.text.slice(0, DETAIL_MAX_CHARS),
            writtenAt: alert.at,
          }),
          { flag: "wx" },
        );
      } catch {
        // Files can change between listing and reading; the next sweep retries.
      }
    }
  });

  const scheduledSweep: PersonalReleaseNotices["Service"]["sweep"] = lock.withPermit(
    Effect.gen(function* () {
      yield* queueWaitingAlerts;
      const seen = yield* wakeups.look;
      const names = yield* Effect.promise(() =>
        NodeFSP.readdir(inbox, { withFileTypes: true }).then(
          (entries) =>
            entries
              .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
              .map((entry) => entry.name)
              .sort(),
          () => [] as Array<string>,
        ),
      );
      const outcomes = yield* Effect.forEach(names, handle);
      const postWakeup: PostNotice = (input) => post({ ...input, id: `wait-${input.id}` });
      const woken = yield* wakeups.finish(seen, postWakeup);
      return [...outcomes, ...woken.map((threadId) => ({ status: "posted", threadId }) as const)];
    }),
  );
  const sweep: PersonalReleaseNotices["Service"]["sweep"] = schedulersOff
    ? Effect.succeed([])
    : scheduledSweep;

  const start: PersonalReleaseNotices["Service"]["start"] = () =>
    schedulersOff
      ? Effect.void
      : forkParked(
          Effect.tryPromise(() => announceReleaseWaker(config.baseDir)).pipe(
            // Without the marker heavy-job.sh keeps its old text and promises no wake-up.
            Effect.catchCause((cause) =>
              Effect.logWarning("release wake-ups not announced", { cause }),
            ),
            Effect.andThen(
              sweep.pipe(
                withStallJob("job:release-notice-sweep"),
                Effect.repeat(Schedule.spaced(RELEASE_NOTICE_SWEEP_MS)),
              ),
            ),
            Effect.asVoid,
          ),
        ).pipe(Effect.asVoid);

  return { start, sweep } satisfies PersonalReleaseNotices["Service"];
});

export const layer = Layer.effect(PersonalReleaseNotices, make);
