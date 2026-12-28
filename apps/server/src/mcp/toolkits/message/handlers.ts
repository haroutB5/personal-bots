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

const makeHandlers = Effect.gen(function* () {
  const engine = yield* Effect.serviceOption(PersonalEngine);
  const push = yield* Effect.serviceOption(PersonalPushService);

  /**
   * hbots: a bot's chat shows messages, not tool items, so the text becomes one (sentMessages.ts).
   * Only an answer to a message the owner sent in this turn does, one each: models also reach for the
   * tool to report progress nobody asked for, and those lines stay out of the chat.
   */
  const showInBotChat = Effect.fn("send_to_user.showInBotChat")(function* (
    text: string,
    turnId: string | null,
  ) {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    if (scope.personalBot === undefined || scope.thread === undefined) return true;
    yield* refuseUnlistedPersonalTool(scope, SEND_TO_USER_TOOL_NAME);
    if (text.trim().length === 0) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "The message is empty.",
      });
    }
    const failed = new OrchestratorMcpFailure({
      code: "orchestration_error",
      message: "The message was not shown. Put it in your final reply instead.",
    });
    if (Option.isNone(engine)) return yield* failed;
    const threadId = scope.thread.threadId;
    // A check that fails must not swallow the answer.
    const owed =
      turnId !== null &&
      (yield* engine.value
        .owesMidTurnReply({ threadId, turnId })
        .pipe(Effect.orElseSucceed(() => true)));
    if (!owed) return false;
    const messageId = yield* postSentMessage(engine.value, { threadId, turnId, text }).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("a bot's mid-turn message could not be written", { threadId, cause }),
      ),
      Effect.mapError(() => failed),
    );
    if (Option.isSome(push)) yield* push.value.notifySentMessage({ threadId, messageId, text });
    return true;
  });

  return {
    send_to_user: McpToolAccess.actsAsCaller((input, activeRunId) =>
      showInBotChat(input.message, activeRunId).pipe(
        Effect.map((shown) =>
          shown
            ? { sentMessage: input.message, message: "Shown to the user. Don't repeat it." }
            : {
                sentMessage: "",
                message:
                  "Not shown: no message from the user is waiting for an answer in this turn. Keep this for your final reply.",
              },
        ),
      ),
    ),
  } satisfies McpToolAccess.Handlers<typeof MessageToolkit.tools>;
});

export const layer = McpToolAccess.toLayer(MessageToolkit, makeHandlers);
