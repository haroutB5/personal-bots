// hbots: personal tests for orchestration-v2/ThreadMessageIntake.test.ts, moved out of upstream's file (phase 3 step 2).
import * as DocumentText from "../../../provider/DocumentText.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2Command,
  type OrchestrationV2ServerCommand,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ServerConfig from "../../../config.ts";
import { PersonalTurnDecisions } from "../../turnContext/PersonalTurnDecisions.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import { OrchestratorDispatchError } from "../../../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadMessageIntake from "../../../orchestration-v2/ThreadMessageIntake.ts";

const dispatchCommand = (command: OrchestrationV2Command, sender = { managesProviders: true }) =>
  ThreadMessageIntake.dispatchCommand(command, sender);

const layerIntakeTest = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-question-intake-",
}).pipe(
  Layer.provideMerge(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  Layer.provideMerge(ServerSettings.layerTest()),
);

const layerFailingDispatchHandler =
  (captured: OrchestrationV2ServerCommand[]) => (command: OrchestrationV2ServerCommand) => {
    captured.push(command);
    return Effect.fail(
      new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "Stop after intake",
      }),
    );
  };

const noPendingRuntimeRequests: ThreadManagementService.ThreadManagementServiceShape["getThreadRecords"] =
  () =>
    Effect.succeed({ runtimeRequests: [] } as unknown as Effect.Success<
      ReturnType<ThreadManagementService.ThreadManagementServiceShape["getThreadRecords"]>
    >);

const layerFailingDispatch = (captured: OrchestrationV2ServerCommand[]) =>
  Layer.mock(ThreadManagementService.ThreadManagementService)({
    dispatch: layerFailingDispatchHandler(captured),
    getThreadRecords: noPendingRuntimeRequests,
  });

it.effect("a bot chat takes the bot's selection and title over the client's", () =>
  Effect.gen(function* () {
    const captured: OrchestrationV2ServerCommand[] = [];
    const botSelection = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-new",
    } as const;
    yield* dispatchCommand({
      type: "message.dispatch",
      commandId: CommandId.make("send-bot-selection"),
      threadId: ThreadId.make("thread-bot"),
      messageId: MessageId.make("message-bot"),
      text: "hello",
      attachments: [],
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-old" },
      titleSeed: "Client title",
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    }).pipe(
      Effect.provide(
        Layer.merge(
          layerFailingDispatch(captured),
          Layer.succeed(PersonalTurnDecisions, {
            modelSelection: () => Effect.succeed(botSelection),
            titleSeed: () => Effect.succeed("Bot title"),
          }),
        ),
      ),
      Effect.result,
    );
    const command = captured[0];
    if (command?.type !== "message.dispatch") throw new Error("Expected a message dispatch.");
    expect(command.modelSelection).toEqual(botSelection);
    expect(command.titleSeed).toBe("Bot title");
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("a thread with no bot keeps the client's selection and seed", () =>
  Effect.gen(function* () {
    const captured: OrchestrationV2ServerCommand[] = [];
    const clientSelection = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-old",
    } as const;
    yield* dispatchCommand({
      type: "message.dispatch",
      commandId: CommandId.make("send-client-selection"),
      threadId: ThreadId.make("thread-plain"),
      messageId: MessageId.make("message-plain"),
      text: "hello",
      attachments: [],
      modelSelection: clientSelection,
      titleSeed: "Client title",
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    }).pipe(Effect.provide(layerFailingDispatch(captured)), Effect.result);
    const command = captured[0];
    if (command?.type !== "message.dispatch") throw new Error("Expected a message dispatch.");
    expect(command.modelSelection).toEqual(clientSelection);
    expect(command.titleSeed).toBe("Client title");
  }).pipe(Effect.provide(layerIntakeTest)),
);
