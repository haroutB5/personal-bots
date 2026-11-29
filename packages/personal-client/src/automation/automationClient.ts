import type {
  EnvironmentId,
  PersonalProjectHistoryResult,
  PersonalProjectId,
  PersonalProjectListResult,
  PersonalRoutineListResult,
  PersonalTask,
  PersonalTaskDetail,
  PersonalTaskId,
  PersonalWorkQuestionsResult,
  PersonalWorkSinceResult,
  ThreadId,
} from "@t3tools/contracts";
import { WS_METHODS } from "@t3tools/contracts";
import type { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import { RegistryContext } from "@effect/atom-react";
import * as Effect from "effect/Effect";
import type { Atom } from "effect/reactivity";
import { useCallback, useContext, useMemo } from "react";

import { useEnvironmentQuery, type EnvironmentQueryView } from "../react/query.ts";
import { foldPersonalTasksFeed } from "./taskFeed.ts";

/**
 * Tasks and routines: the live task feed, task detail and history, and every
 * routine mutation the Tasks screens run. Shared by web and phone so both read
 * the same atoms and refresh the same lists; the caller owns the runtime.
 */
export function createPersonalAutomationClient<R, ER>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, ER>,
  options?: {
    /**
     * Shared `personalTasks.subscribe` atom family (e.g. from `createPersonalBotsClient`)
     * so screens reading `bots.usePersonalTasks` and `automation.usePersonalTasks` share
     * one live WebSocket subscription instead of opening two identical streams.
     */
    readonly personalTasksFeed?:
      | ReturnType<
          typeof createEnvironmentRpcSubscriptionAtomFamily<
            R,
            ER,
            typeof WS_METHODS.personalTasksSubscribe,
            ReadonlyMap<string, PersonalTask>
          >
        >
      | undefined;
  },
) {
  const personalTasksFeed =
    options?.personalTasksFeed ??
    createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "personal-tasks:feed",
      tag: WS_METHODS.personalTasksSubscribe,
      transform: foldPersonalTasksFeed,
    });

  const personalTaskDetail = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "personal-tasks:get",
    tag: WS_METHODS.personalTasksGet,
    // The live feed moves a running task; the detail refetches on that move.
    staleTimeMs: 2_000,
  });

  /** A task's tree beyond what the feed replays: named tasks and their children. */
  const personalTaskRelated = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "personal-tasks:related",
    tag: WS_METHODS.personalTasksRelated,
    staleTimeMs: 30_000,
  });

  /** Pages of finished tasks, newest first, for "Show older tasks". */
  const personalTaskHistory = createEnvironmentRpcCommand(runtime, {
    label: "personal-tasks:history",
    tag: WS_METHODS.personalTasksHistory,
  });

  const personalRoutinesList = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "personal-routines:list",
    tag: WS_METHODS.personalRoutinesList,
    staleTimeMs: 5_000,
    // Next-run times and occurrences move on the server's clock.
    refreshIntervalMs: 30_000,
  });

  const personalProjectsList = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "personal-projects:list",
    tag: WS_METHODS.personalProjectsList,
    staleTimeMs: 5_000,
    refreshIntervalMs: 30_000,
  });

  /** One goal's recorded plan changes and linked tasks, while its sheet is open. */
  const personalProjectsHistory = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "personal-projects:history",
    tag: WS_METHODS.personalProjectsHistory,
    staleTimeMs: 5_000,
  });

  /** What happened before the Work tab's seen marker, newest first. */
  const personalWorkSince = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "personal-work:since",
    tag: WS_METHODS.personalWorkSince,
    staleTimeMs: 5_000,
    refreshIntervalMs: 30_000,
  });

  /** Bot questions the Work tab can answer, refreshed like the digest. */
  const personalWorkQuestions = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "personal-work:questions",
    tag: WS_METHODS.personalWorkQuestions,
    staleTimeMs: 5_000,
    refreshIntervalMs: 30_000,
  });

  /** Every answer redraws the question list the Work tab reads. */
  const refreshWorkQuestions = (target: CommandTarget, registry: Registry) =>
    Effect.sync(() =>
      registry.refresh(
        personalWorkQuestions({ environmentId: target.environmentId, input: {} }) as never,
      ),
    );

  /**
   * Redraws the Work questions now. The server hides a question once its chat was
   * opened, so the phone asks again right after it leaves one instead of waiting
   * for the 30 s poll. Nothing happens for a null environment.
   */
  const refreshPersonalWorkQuestions = (
    registry: Registry,
    environmentId: EnvironmentId | null,
  ): void => {
    if (environmentId === null) return;
    registry.refresh(personalWorkQuestions({ environmentId, input: {} }) as never);
  };

  const personalWorkAnswer = createEnvironmentRpcCommand(runtime, {
    label: "personal-work:answer",
    tag: WS_METHODS.personalWorkAnswer,
    onSuccess: refreshWorkQuestions,
  });

  type CommandTarget = { readonly environmentId: EnvironmentId };
  type Registry = { refresh: (atom: never) => void };

  /** Every routine command redraws the one list the Tasks screens read. */
  const refreshRoutines = (target: CommandTarget, registry: Registry) =>
    Effect.sync(() =>
      registry.refresh(
        personalRoutinesList({ environmentId: target.environmentId, input: {} }) as never,
      ),
    );

  /** Redraws the goals list and one goal's history, as an owner's move on it changes both. */
  const refreshPersonalGoal = (
    registry: Registry,
    environmentId: EnvironmentId,
    projectId: PersonalProjectId,
  ): void => {
    registry.refresh(personalProjectsList({ environmentId, input: {} }) as never);
    registry.refresh(personalProjectsHistory({ environmentId, input: { projectId } }) as never);
  };

  /** Done, Snooze 1 day or Drop on a goal. */
  const personalProjectOwnerAction = createEnvironmentRpcCommand(runtime, {
    label: "personal-projects:owner-action",
    tag: WS_METHODS.personalProjectsOwnerAction,
    onSuccess: (target, registry) =>
      Effect.sync(() =>
        refreshPersonalGoal(registry, target.environmentId, target.input.projectId),
      ),
  });

  const personalTaskCancel = createEnvironmentRpcCommand(runtime, {
    label: "personal-tasks:cancel",
    tag: WS_METHODS.personalTasksCancel,
  });

  const personalTaskRetry = createEnvironmentRpcCommand(runtime, {
    label: "personal-tasks:retry",
    tag: WS_METHODS.personalTasksRetry,
  });

  const personalRoutineCreate = createEnvironmentRpcCommand(runtime, {
    label: "personal-routines:create",
    tag: WS_METHODS.personalRoutinesCreate,
    onSuccess: refreshRoutines,
  });

  const personalRoutineUpdate = createEnvironmentRpcCommand(runtime, {
    label: "personal-routines:update",
    tag: WS_METHODS.personalRoutinesUpdate,
    onSuccess: refreshRoutines,
  });

  const personalRoutineDelete = createEnvironmentRpcCommand(runtime, {
    label: "personal-routines:delete",
    tag: WS_METHODS.personalRoutinesDelete,
    onSuccess: refreshRoutines,
  });

  const personalRoutinePause = createEnvironmentRpcCommand(runtime, {
    label: "personal-routines:pause",
    tag: WS_METHODS.personalRoutinesPause,
    onSuccess: refreshRoutines,
  });

  const personalRoutineResume = createEnvironmentRpcCommand(runtime, {
    label: "personal-routines:resume",
    tag: WS_METHODS.personalRoutinesResume,
    onSuccess: refreshRoutines,
  });

  const personalRoutinesDeleteMany = createEnvironmentRpcCommand(runtime, {
    label: "personal-routines:delete-many",
    tag: WS_METHODS.personalRoutinesDeleteMany,
    onSuccess: refreshRoutines,
  });

  const personalRoutinesSetEnabledMany = createEnvironmentRpcCommand(runtime, {
    label: "personal-routines:set-enabled-many",
    tag: WS_METHODS.personalRoutinesSetEnabledMany,
    onSuccess: refreshRoutines,
  });

  const personalRoutineRunNow = createEnvironmentRpcCommand(runtime, {
    label: "personal-routines:run-now",
    tag: WS_METHODS.personalRoutinesRunNow,
    onSuccess: refreshRoutines,
  });

  const personalRoutineRegenerateHook = createEnvironmentRpcCommand(runtime, {
    label: "personal-routines:regenerate-hook",
    tag: WS_METHODS.personalRoutinesRegenerateHook,
    onSuccess: refreshRoutines,
  });

  function usePersonalTasks(environmentId: EnvironmentId | null): {
    readonly tasks: ReadonlyMap<string, PersonalTask> | null;
    readonly error: string | null;
  } {
    const atom = useMemo(
      () => (environmentId === null ? null : personalTasksFeed({ environmentId, input: {} })),
      [environmentId],
    );
    const query = useEnvironmentQuery(atom);
    return { tasks: query.data, error: query.error };
  }

  function usePersonalTaskDetail(
    environmentId: EnvironmentId | null,
    taskId: PersonalTaskId,
  ): EnvironmentQueryView<PersonalTaskDetail> {
    const atom = useMemo(
      () =>
        environmentId === null ? null : personalTaskDetail({ environmentId, input: { taskId } }),
      [environmentId, taskId],
    );
    return useEnvironmentQuery(atom);
  }

  /** Summaries of named tasks, with their children. Null input: nothing. */
  function usePersonalRelatedTasks(
    environmentId: EnvironmentId | null,
    input: {
      readonly threadId?: ThreadId;
      readonly taskIds?: ReadonlyArray<PersonalTaskId>;
    } | null,
  ): ReadonlyArray<PersonalTask> | null {
    const key = input === null ? null : JSON.stringify(input);
    const atom = useMemo(
      () =>
        environmentId === null || key === null
          ? null
          : personalTaskRelated({ environmentId, input: JSON.parse(key) as typeof input & {} }),
      [environmentId, key],
    );
    return useEnvironmentQuery(atom).data?.tasks ?? null;
  }

  function usePersonalRoutines(
    environmentId: EnvironmentId | null,
  ): EnvironmentQueryView<PersonalRoutineListResult> {
    const atom = useMemo(
      () => (environmentId === null ? null : personalRoutinesList({ environmentId, input: {} })),
      [environmentId],
    );
    return useEnvironmentQuery(atom);
  }

  function usePersonalProjects(
    environmentId: EnvironmentId | null,
  ): EnvironmentQueryView<PersonalProjectListResult> {
    const atom = useMemo(
      () => (environmentId === null ? null : personalProjectsList({ environmentId, input: {} })),
      [environmentId],
    );
    return useEnvironmentQuery(atom);
  }

  /** One goal's history while its sheet is open; null input keeps the request off. */
  function usePersonalProjectHistory(
    environmentId: EnvironmentId | null,
    projectId: string | null,
  ): EnvironmentQueryView<PersonalProjectHistoryResult> {
    const atom = useMemo(
      () =>
        environmentId === null || projectId === null
          ? null
          : personalProjectsHistory({
              environmentId,
              input: { projectId: projectId as PersonalProjectId },
            }),
      [environmentId, projectId],
    );
    return useEnvironmentQuery(atom);
  }

  /** The digest for `sinceIso` (a server asOf); null input keeps the request off. */
  function usePersonalWorkSince(
    environmentId: EnvironmentId | null,
    sinceIso: string | null,
  ): EnvironmentQueryView<PersonalWorkSinceResult> {
    const atom = useMemo(
      () =>
        environmentId === null || sinceIso === null
          ? null
          : personalWorkSince({
              environmentId,
              input: { since: sinceIso },
            }),
      [environmentId, sinceIso],
    );
    return useEnvironmentQuery(atom);
  }

  /**
   * A function that redraws the Work questions. It reads the registry only, so a
   * chat that calls it does not start the questions poll.
   */
  function useRefreshPersonalWorkQuestions(environmentId: EnvironmentId | null): () => void {
    const registry = useContext(RegistryContext);
    return useCallback(
      () => refreshPersonalWorkQuestions(registry, environmentId),
      [registry, environmentId],
    );
  }

  /** The bot questions the Work tab can answer; polls every 30 s while focused. */
  function usePersonalWorkQuestions(
    environmentId: EnvironmentId | null,
  ): EnvironmentQueryView<PersonalWorkQuestionsResult> {
    const atom = useMemo(
      () => (environmentId === null ? null : personalWorkQuestions({ environmentId, input: {} })),
      [environmentId],
    );
    return useEnvironmentQuery(atom);
  }

  return {
    personalTasksFeed,
    personalTaskDetail,
    personalTaskRelated,
    personalTaskHistory,
    personalRoutinesList,
    personalProjectsList,
    personalProjectsHistory,
    personalWorkSince,
    personalWorkQuestions,
    refreshPersonalWorkQuestions,
    personalWorkAnswer,
    personalProjectOwnerAction,
    refreshPersonalGoal,
    personalTaskCancel,
    personalTaskRetry,
    personalRoutineCreate,
    personalRoutineUpdate,
    personalRoutineDelete,
    personalRoutinePause,
    personalRoutineResume,
    personalRoutinesDeleteMany,
    personalRoutinesSetEnabledMany,
    personalRoutineRunNow,
    personalRoutineRegenerateHook,
    usePersonalTasks,
    usePersonalTaskDetail,
    usePersonalRelatedTasks,
    usePersonalRoutines,
    usePersonalProjects,
    usePersonalProjectHistory,
    usePersonalWorkSince,
    usePersonalWorkQuestions,
    useRefreshPersonalWorkQuestions,
  };
}

export type PersonalAutomationClient = ReturnType<typeof createPersonalAutomationClient>;
