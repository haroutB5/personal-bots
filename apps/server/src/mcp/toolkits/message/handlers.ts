import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { SEND_TO_USER_TOOL_NAME } from "@t3tools/shared/toolOutput";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { PersonalEngine } from "../../../personal/engine/PersonalEngine.ts";
import { PersonalPushService } from "../../../personal/push/PersonalPushService.ts";
import { postSentMessage } from "../../../personal/sentMessages.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { refuseUnlistedPersonalTool } from "../../McpToolExposure.ts";
import { MessageToolkit } from "./tools.ts";

const notShown = (message: string) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message });

const makeHandlers = Effect.gen(function* () {
  const engine = yield* Effect.serviceOption(PersonalEngine);
  const push = yield* Effect.serviceOption(PersonalPushService);

  /** hbots: a bot's chat shows messages, not tool items, so the text becomes one (sentMessages.ts). */
  const showInBotChat = Effect.fn("send_to_user.showInBotChat")(function* (
    text: string,
    turnId: string | null,
  ) {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    if (scope.personalBot === undefined || scope.thread === undefined) return;
    yield* refuseUnlistedPersonalTool(scope, SEND_TO_USER_TOOL_NAME);
    if (text.trim().length === 0) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "The message is empty.",
      });
    }
    const failed = notShown("The message was not shown. Put it in your final reply instead.");
    if (Option.isNone(engine)) return yield* failed;
    const threadId = scope.thread.threadId;
    const messageId = yield* postSentMessage(engine.value, { threadId, turnId, text }).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("a bot's mid-turn message could not be written", { threadId, cause }),
      ),
      Effect.mapError(() => failed),
    );
    if (Option.isSome(push)) yield* push.value.notifySentMessage({ threadId, messageId, text });
  });

  return {
    send_to_user: McpToolAccess.actsAsCaller((input, activeRunId) =>
      showInBotChat(input.message, activeRunId).pipe(
        Effect.as({
          sentMessage: input.message,
          message: "Shown to the user. Don't repeat it.",
        }),
      ),
    ),
  } satisfies McpToolAccess.Handlers<typeof MessageToolkit.tools>;
});

export const layer = McpToolAccess.toLayer(MessageToolkit, makeHandlers);
