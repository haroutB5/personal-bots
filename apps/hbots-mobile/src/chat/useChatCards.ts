import type {
  EnvironmentId,
  PersonalBot,
  PersonalConnectionApproval,
  PersonalMemoryRulesUsage,
  PersonalSecretRequest,
  ServerProvider,
} from "@t3tools/contracts";
import * as Redacted from "effect/Redacted";
import * as DateTime from "effect/DateTime";
import {
  placeDelegationCards,
  type ConversationItem,
} from "@hbots/personal-client/conversation/conversationModel";
import {
  delegatedChildren,
  threadIdsWaitingOnBackground,
  waitingLabelsByThread,
} from "@hbots/personal-client/conversation/delegationModel";
import {
  deriveConnectionApprovalCards,
  type ConnectionApprovalOutcome,
} from "@hbots/personal-client/conversation/connectionApprovalCards";
import { placeChatCards } from "@hbots/personal-client/conversation/feedCards";
import { deriveToolApprovalCards } from "@hbots/personal-client/conversation/toolApprovalCards";
import { deriveLeadBotChangeCards } from "@hbots/personal-client/conversation/leadBotChangeCards";
import { deriveMemoryCards } from "@hbots/personal-client/conversation/memoryCards";
import {
  createQuestionCardProjector,
  pendingQuestionRequests,
  type QuestionProjection,
  type QuestionRequest,
} from "@hbots/personal-client/conversation/questionCards";
import {
  deriveSecretRequestCards,
  type SecretRequestHistoryEntry,
  type SecretRequestOutcome,
} from "@hbots/personal-client/conversation/secretRequestCards";
import type { SecretAccessChoice } from "@hbots/personal-client/settings/secretAccess";
import { mergeTaskLists } from "@hbots/personal-client/conversation/taskPresentation";
import { placeCallCards } from "@hbots/personal-client/conversation/conversationModel";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";

import type { ChatEnvironment } from "./chatEnvironment";
import type { CardContext } from "./cards/types";
import { secretCommandError, withSecretError } from "./cards/secretRequestCardModel";
import type { NativePersonal } from "../personal/nativePersonalClient";
import { appendSecretOutcome } from "./secretOutcomeModel";
import { useVoiceCallCards } from "../voice/useVoiceCallCards";
import { readSecretOutcomeHistory, writeSecretOutcomeHistory } from "./secretOutcomeStore";

interface SeenUserInputs {
  readonly threadId: string;
  readonly requests: ReadonlyMap<string, QuestionRequest>;
}

/**
 * The feed's cards for one chat: questions asked here, delegated tasks and
 * their work records, team-lead changes and memory changes. The card list is
 * placed into `items` exactly where the web puts it, so the phone transcript
 * reads in the same order.
 */
export function useChatCards(input: {
  readonly native: NativePersonal;
  readonly chat: ChatEnvironment;
  readonly environmentId: EnvironmentId | null;
  readonly threadId: string;
  readonly projection: QuestionProjection | null;
  readonly items: ReadonlyArray<ConversationItem>;
  readonly bots: ReadonlyArray<PersonalBot>;
  readonly botName: string;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly nowMs: number;
  readonly stale: boolean;
  readonly onOpenChat: (botId: string, threadId: string) => void;
  readonly voiceCallsEnabled: boolean;
  readonly onStartCall: (() => void) | null;
  readonly onRevealCard?: (itemId: string) => void;
  readonly cardMaxHeight?: number | null;
}): {
  readonly items: ConversationItem[];
  readonly context: CardContext;
  readonly rulesUsage: PersonalMemoryRulesUsage | null;
  /** This chat's own task waits on background work (the header's "Working in background"). */
  readonly workingInBackground: boolean;
} {
  const { native, environmentId, threadId } = input;
  const [projectQuestions] = useState(() => createQuestionCardProjector());
  const userInputs = useMemo(
    () => (input.projection === null ? [] : pendingQuestionRequests(input.projection)),
    [input.projection],
  );

  // Remember every request this screen showed, so an answered card keeps its
  // place with the answer instead of vanishing under the thumb.
  const [seen, setSeen] = useState<SeenUserInputs>(() => ({
    threadId,
    requests: new Map(),
  }));
  const sameThread = seen.threadId === threadId;
  if (
    !sameThread ||
    userInputs.some(
      (request) => seen.requests.get(request.requestId)?.createdAt !== request.createdAt,
    )
  ) {
    const requests = new Map<string, QuestionRequest>(sameThread ? seen.requests : []);
    for (const request of userInputs) requests.set(request.requestId, request);
    setSeen({ threadId, requests });
  }

  const questionCards = useMemo(
    () =>
      input.projection === null
        ? []
        : projectQuestions(
            input.projection,
            seen.threadId === threadId ? seen.requests : new Map(),
          ),
    [input.projection, projectQuestions, seen, threadId],
  );

  // Tool calls the bot's CLI is holding for Approve or Deny (Claude Code's
  // safety checks still ask under full access). Pending only: a resolved
  // request leaves the projection and its card goes with it.
  const toolApprovals = useMemo(
    () => deriveToolApprovalCards(input.projection),
    [input.projection],
  );

  const memoryQuery = native.bots.usePersonalMemoryCards(environmentId, threadId);
  const memoryChanges = useMemo(
    () => deriveMemoryCards(memoryQuery.data?.cards ?? [], threadId),
    [memoryQuery.data, threadId],
  );

  const pendingSecretsQuery = native.bots.usePersonalPendingSecrets(environmentId);
  const pendingSecrets = useMemo(
    () => pendingSecretsQuery.data?.requests ?? [],
    [pendingSecretsQuery.data],
  );
  const [seenSecrets, setSeenSecrets] = useState<ReadonlyMap<string, PersonalSecretRequest>>(
    () => new Map(),
  );
  const [secretOutcomes, setSecretOutcomes] = useState<ReadonlyMap<string, SecretRequestOutcome>>(
    () => new Map(),
  );
  const [secretHistory, setSecretHistory] = useState<ReadonlyArray<SecretRequestHistoryEntry>>(() =>
    environmentId === null ? [] : readSecretOutcomeHistory(environmentId),
  );
  const [respondingSecretIds, setRespondingSecretIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [secretErrors, setSecretErrors] = useState<ReadonlyMap<string, string>>(() => new Map());
  if (pendingSecrets.some((request) => !seenSecrets.has(request.requestId))) {
    const next = new Map(seenSecrets);
    for (const request of pendingSecrets) next.set(request.requestId, request);
    setSeenSecrets(next);
  }
  const secretCards = useMemo(
    () =>
      deriveSecretRequestCards(
        pendingSecrets,
        threadId,
        seenSecrets,
        secretOutcomes,
        secretHistory,
      ),
    [pendingSecrets, secretHistory, secretOutcomes, seenSecrets, threadId],
  );

  const approvalsQuery = native.bots.usePersonalConnectionApprovals(environmentId);
  const pendingApprovals = useMemo(
    () => approvalsQuery.data?.approvals ?? [],
    [approvalsQuery.data],
  );
  const [seenApprovals, setSeenApprovals] = useState<
    ReadonlyMap<string, PersonalConnectionApproval>
  >(() => new Map());
  const [approvalOutcomes, setApprovalOutcomes] = useState<
    ReadonlyMap<string, ConnectionApprovalOutcome>
  >(() => new Map());
  const [respondingApprovalIds, setRespondingApprovalIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  if (pendingApprovals.some((approval) => !seenApprovals.has(approval.approvalId))) {
    const next = new Map(seenApprovals);
    for (const approval of pendingApprovals) next.set(approval.approvalId, approval);
    setSeenApprovals(next);
  }
  const approvalCards = useMemo(
    () =>
      deriveConnectionApprovalCards(pendingApprovals, threadId, seenApprovals, approvalOutcomes),
    [approvalOutcomes, pendingApprovals, seenApprovals, threadId],
  );

  const loginQuery = native.bots.usePersonalLoginRequests(environmentId, threadId);
  const loginRequests = useMemo(
    () =>
      (loginQuery.data?.requests ?? []).filter((request) => String(request.threadId) === threadId),
    [loginQuery.data, threadId],
  );

  // Neither failures nor defects are reported to the console for fulfill:
  // the card shows the server's message, and a defect cause could carry a
  // client-side encode error for the payload.
  const fulfillSecret = native.client.useAtomCommand(native.bots.personalSecretsFulfill, {
    reportFailure: false,
    reportDefect: false,
  });
  const cancelSecret = native.client.useAtomCommand(native.bots.personalSecretsCancel, {
    reportFailure: false,
  });
  const decideApproval = native.client.useAtomCommand(
    native.bots.personalConnectionApprovalsDecide,
    { reportFailure: false },
  );

  const latestSecretState = useRef({
    environmentId,
    pendingSecrets,
    seenSecrets,
    secretHistory,
    refreshPendingSecrets: pendingSecretsQuery.refresh,
    refreshApprovals: approvalsQuery.refresh,
  });
  useLayoutEffect(() => {
    latestSecretState.current = {
      environmentId,
      pendingSecrets,
      seenSecrets,
      secretHistory,
      refreshPendingSecrets: pendingSecretsQuery.refresh,
      refreshApprovals: approvalsQuery.refresh,
    };
  });

  const rememberSecretOutcome = useCallback((requestId: string, outcome: SecretRequestOutcome) => {
    const {
      environmentId: envId,
      pendingSecrets: currentPending,
      seenSecrets: currentSeen,
      secretHistory: currentHistory,
    } = latestSecretState.current;
    if (envId === null) return;
    const request =
      currentPending.find((entry) => String(entry.requestId) === requestId) ??
      currentSeen.get(requestId);
    if (request === undefined) return;
    const next = appendSecretOutcome(currentHistory, {
      requestId,
      threadId: String(request.threadId),
      createdAtMs: DateTime.toEpochMillis(request.createdAt),
      name: request.name,
      label: request.label,
      outcome,
    });
    setSecretHistory(next);
    writeSecretOutcomeHistory(envId, next);
  }, []);

  const clearSecretError = useCallback((requestId: string) => {
    setSecretErrors((current) => withSecretError(current, requestId, null));
  }, []);

  const provideSecret = useCallback(
    (requestId: string, value: string, shared: boolean, access: SecretAccessChoice) => {
      const envId = latestSecretState.current.environmentId;
      if (envId === null) return;
      setSecretErrors((current) => withSecretError(current, requestId, null));
      setRespondingSecretIds((current) => new Set(current).add(requestId));
      void fulfillSecret({
        environmentId: envId,
        input: {
          requestId: requestId as never,
          value: Redacted.make(value),
          shared,
          mode: access.mode,
          origins: [...access.origins],
          placement: access.placement,
        },
      }).then((result) => {
        if (result._tag === "Success") {
          setSecretOutcomes((current) => new Map(current).set(requestId, "provided"));
          rememberSecretOutcome(requestId, "provided");
          setSecretErrors((current) => withSecretError(current, requestId, null));
        } else {
          const message = secretCommandError(result, "Couldn't save this secret. Try again.");
          if (message !== null) {
            setSecretErrors((current) => withSecretError(current, requestId, message));
          }
        }
        setRespondingSecretIds((current) => {
          const next = new Set(current);
          next.delete(requestId);
          return next;
        });
        latestSecretState.current.refreshPendingSecrets();
      });
    },
    [fulfillSecret, rememberSecretOutcome],
  );

  const declineSecret = useCallback(
    (requestId: string) => {
      const envId = latestSecretState.current.environmentId;
      if (envId === null) return;
      setSecretErrors((current) => withSecretError(current, requestId, null));
      setRespondingSecretIds((current) => new Set(current).add(requestId));
      void cancelSecret({
        environmentId: envId,
        input: { requestId: requestId as never },
      }).then((result) => {
        if (result._tag === "Success") {
          setSecretOutcomes((current) => new Map(current).set(requestId, "declined"));
          rememberSecretOutcome(requestId, "declined");
          setSecretErrors((current) => withSecretError(current, requestId, null));
        } else {
          const message = secretCommandError(result, "Couldn't decline this request. Try again.");
          if (message !== null) {
            setSecretErrors((current) => withSecretError(current, requestId, message));
          }
        }
        setRespondingSecretIds((current) => {
          const next = new Set(current);
          next.delete(requestId);
          return next;
        });
        latestSecretState.current.refreshPendingSecrets();
      });
    },
    [cancelSecret, rememberSecretOutcome],
  );

  const decideConnectionApproval = useCallback(
    (approvalId: string, decision: "approved" | "denied") => {
      const envId = latestSecretState.current.environmentId;
      if (envId === null) return;
      setRespondingApprovalIds((current) => new Set(current).add(approvalId));
      void decideApproval({
        environmentId: envId,
        input: { approvalId: approvalId as never, decision },
      }).then((result) => {
        if (result._tag === "Success") {
          setApprovalOutcomes((current) => new Map(current).set(approvalId, decision));
        }
        setRespondingApprovalIds((current) => {
          const next = new Set(current);
          next.delete(approvalId);
          return next;
        });
        latestSecretState.current.refreshApprovals();
      });
    },
    [decideApproval],
  );

  const leadQuery = native.bots.usePersonalLeadBotChanges(environmentId);
  const leadBotChanges = useMemo(
    () => deriveLeadBotChangeCards(leadQuery.data?.changes ?? [], threadId),
    [leadQuery.data, threadId],
  );

  const taskFeed = native.bots.usePersonalTasks(environmentId);
  const relatedTasks = native.bots.usePersonalRelatedTasks(environmentId, threadId);
  const tasks = useMemo(() => {
    const merged = mergeTaskLists(taskFeed.data ?? null, relatedTasks.data?.tasks ?? null);
    return merged === null ? [] : [...merged.values()];
  }, [taskFeed.data, relatedTasks.data]);
  const children = useMemo(() => delegatedChildren(threadId, tasks), [tasks, threadId]);
  const nameOf = useMemo(() => {
    const names = new Map(input.bots.map((bot) => [bot.botId as string, bot.name]));
    return (botId: string) => names.get(botId) ?? null;
  }, [input.bots]);
  const waitingLabels = useMemo(() => waitingLabelsByThread(tasks, nameOf), [tasks, nameOf]);
  // This chat's own task replied and waits on background work: the header
  // says "Working in background", like the Bots row and the parent's card.
  const workingInBackground = useMemo(
    () => threadIdsWaitingOnBackground(tasks).has(threadId),
    [tasks, threadId],
  );

  const callCards = useVoiceCallCards({
    native,
    threadId,
    enabled: input.voiceCallsEnabled,
    nowMs: input.nowMs,
  });

  const items = useMemo(() => {
    const withDelegations = placeDelegationCards(input.items, children);
    return placeCallCards(
      placeChatCards(withDelegations, {
        questions: questionCards,
        secrets: secretCards,
        logins: loginRequests,
        connectionApprovals: approvalCards,
        leadBotChanges,
        memoryChanges,
        toolApprovals,
      }),
      callCards,
    );
  }, [
    approvalCards,
    callCards,
    children,
    input.items,
    leadBotChanges,
    loginRequests,
    memoryChanges,
    questionCards,
    secretCards,
    toolApprovals,
  ]);

  const botsById = useMemo(
    () => new Map(input.bots.map((bot) => [bot.botId as string, bot] as const)),
    [input.bots],
  );
  const context = useMemo<CardContext>(
    () => ({
      native,
      chat: input.chat,
      environmentId,
      threadId,
      nowMs: input.nowMs,
      stale: input.stale,
      botName: input.botName,
      botNameOf: (botId) => botsById.get(botId)?.name,
      findBot: (botId) => botsById.get(botId) ?? null,
      providers: input.providers,
      waitingLabelFor: (id) => (id === null ? null : (waitingLabels.get(id) ?? null)),
      onOpenChat: input.onOpenChat,
      onStartCall: input.onStartCall,
      revealCard: input.onRevealCard,
      cardMaxHeight: input.cardMaxHeight ?? null,
      secrets: {
        respondingIds: respondingSecretIds,
        errorsById: secretErrors,
        onProvide: provideSecret,
        onDecline: declineSecret,
        onClearError: clearSecretError,
      },
      connectionApprovals: {
        respondingIds: respondingApprovalIds,
        onDecide: decideConnectionApproval,
      },
    }),
    [
      botsById,
      clearSecretError,
      decideConnectionApproval,
      declineSecret,
      environmentId,
      input.botName,
      input.cardMaxHeight,
      input.chat,
      input.nowMs,
      input.onOpenChat,
      input.onStartCall,
      input.onRevealCard,
      input.providers,
      input.stale,
      native,
      provideSecret,
      respondingApprovalIds,
      respondingSecretIds,
      secretErrors,
      threadId,
      waitingLabels,
    ],
  );

  const rulesUsage = native.bots.usePersonalMemoryRulesUsage(environmentId);

  return { items, context, rulesUsage: rulesUsage.data, workingInBackground };
}
