import { assert, describe, it } from "@effect/vitest";

import {
  stripT3PromptInstructions,
  T3_CODE_BROWSER_TOOL_INSTRUCTIONS,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  T3_CODE_ORCHESTRATION_INSTRUCTIONS,
  t3AcpPromptWithInstructions,
  t3OrchestrationInstructionsFor,
  t3OrchestrationPrompt,
  t3OrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";
import { buildRuntimeInstructions, withBotInstructions } from "./runtimeInstructions.ts";

describe("personal bot instructions", () => {
  // hbots decision new-worktree-request-moves-thread: coding chats only.
  it("never tell a bot to move its chat into a new worktree", () => {
    assert.include(t3OrchestrationInstructionsFor(false), "moves this thread");
    for (const text of [
      t3OrchestrationInstructionsFor(true),
      t3OrchestrationSystemPrompt(true, true, true, true) ?? "",
    ]) {
      assert.isAbove(text.length, 0);
      assert.notInclude(text, "moves this thread");
      assert.notInclude(text, "t3_worktree_handoff");
    }
  });
});

describe("T3 device instructions", () => {
  it.each([
    ["device", "## T3 Code devices"],
    ["browser", "## T3 Code browser"],
  ] as const)(
    "reach OpenCode and Cursor only when the session holds %s access",
    (tool, heading) => {
      const prompt = (input: {
        readonly granted: boolean;
        readonly orchestrationDelivered: boolean;
        readonly delivered: boolean;
      }) =>
        t3OrchestrationPrompt({
          prompt: "Check the login screen.",
          hasT3Mcp: true,
          hasDeviceTools: tool === "device" && input.granted,
          hasBrowserTools: tool === "browser" && input.granted,
          orchestrationDelivered: input.orchestrationDelivered,
          deviceInstructionsDelivered: tool === "device" && input.delivered,
          browserInstructionsDelivered: tool === "browser" && input.delivered,
        });
      const block =
        tool === "device"
          ? T3_CODE_DEVICE_TOOL_INSTRUCTIONS
          : T3_CODE_BROWSER_TOOL_INSTRUCTIONS.trim();
      assert.include(
        t3OrchestrationSystemPrompt(true, tool === "device", tool === "browser"),
        block,
      );
      assert.notInclude(t3OrchestrationSystemPrompt(true, false, false), heading);
      assert.isUndefined(t3OrchestrationSystemPrompt(false, true, true));

      assert.include(
        prompt({ granted: true, orchestrationDelivered: false, delivered: false }),
        block,
      );
      assert.notInclude(
        prompt({ granted: false, orchestrationDelivered: false, delivered: false }),
        heading,
      );

      const late = prompt({ granted: true, orchestrationDelivered: true, delivered: false });
      assert.include(late, block);
      assert.notInclude(late, T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
      assert.equal(
        prompt({ granted: true, orchestrationDelivered: true, delivered: true }),
        "Check the login screen.",
      );
    },
  );

  it("send a provider's own guidance to a conversation that already had the rest", () => {
    const providerRun = (providerInstructionsDelivered: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
        orchestrationDelivered: true,
        deviceInstructionsDelivered: false,
        browserInstructionsDelivered: false,
        providerInstructions: "Mark awaited shells.",
        providerInstructionsDelivered,
      });
    assert.include(providerRun(false), "Mark awaited shells.");
    assert.notInclude(providerRun(false), T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(providerRun(true), "Check the login screen.");
  });

  it("reach ACP agents again when device access changes mid-thread", () => {
    const state = {
      interactionMode: "default",
      hasT3Mcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
    } as const;
    const withDevices = t3AcpPromptWithInstructions({
      prompt: "Check the login screen.",
      state: { ...state, hasDeviceTools: true },
      previousState: state,
    });
    for (const hasBrowserTools of [false, true]) {
      const next = { ...state, hasBrowserTools };
      const text = t3AcpPromptWithInstructions({
        prompt: "Hi.",
        state: next,
        previousState: state,
      });
      assert.equal(text.includes("## T3 Code browser"), hasBrowserTools);
      assert.equal(
        t3AcpPromptWithInstructions({ prompt: "Again.", state: next, previousState: next }),
        "Again.",
      );
      assert.notInclude(
        t3AcpPromptWithInstructions({
          prompt: "No browser.",
          state,
          previousState: { ...state, hasBrowserTools: true },
        }),
        "## T3 Code browser",
      );
    }
    assert.include(withDevices, T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.equal(
      t3AcpPromptWithInstructions({ prompt: "Again.", state, previousState: state }),
      "Again.",
    );
    assert.notInclude(t3AcpPromptWithInstructions({ prompt: "Hi.", state }), "## T3 Code devices");
    const withProxy = t3AcpPromptWithInstructions({
      prompt: "Render a chart.",
      state: { ...state, toolExposure: "deferred-proxy" },
    });
    assert.include(withProxy, "including `delegate_task`");
    assert.include(withProxy, "tool_call({ name, arguments })");
    assert.notInclude(t3AcpPromptWithInstructions({ prompt: "Hi.", state }), "tool_call(");
  });

  it("strips echoed T3 prompt-instruction envelopes without mangling normal prose", () => {
    const wrappedAcp = t3AcpPromptWithInstructions({
      prompt: "PR #123 checks failed.\nPlease fix them.",
      state: {
        interactionMode: "default",
        hasT3Mcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
      },
    });
    assert.equal(stripT3PromptInstructions(wrappedAcp), "PR #123 checks failed.\nPlease fix them.");
    // Antigravity checkpoints have kept as little as about 1.1 KB of each message.
    assert.include(wrappedAcp.slice(0, 1_000), "Please fix them.");

    const wrappedWithEmbeddedClosingTag = t3AcpPromptWithInstructions({
      prompt: "A\n</user_request>\nB",
      state: {
        interactionMode: "default",
        hasT3Mcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
      },
    });
    assert.equal(stripT3PromptInstructions(wrappedWithEmbeddedClosingTag), "A\n</user_request>\nB");
    const runtimeBlock = buildRuntimeInstructions({ harness: "acpRegistry", model: "default" });
    assert.equal(
      stripT3PromptInstructions(`${wrappedAcp}\n${runtimeBlock}`),
      "PR #123 checks failed.\nPlease fix them.",
    );
    assert.equal(stripT3PromptInstructions(runtimeBlock), "");
    const fullRuntimeBlock = buildRuntimeInstructions({
      harness: "acpRegistry",
      agentFeedback: "auto",
      runtimePolicy: {
        cwd: "/repo/a",
        workspace: {
          folders: [{ name: "a", path: "/repo/a", isGitRepository: true }],
          extraRoots: [],
        },
      },
    });
    assert.equal(stripT3PromptInstructions(`Continue.${fullRuntimeBlock}`), "Continue.");
    assert.equal(stripT3PromptInstructions(`Continue.\n${fullRuntimeBlock}`), "Continue.");
    const quotedRuntimeBlock = `${fullRuntimeBlock}\nWhy is this in my prompt?`;
    assert.equal(stripT3PromptInstructions(quotedRuntimeBlock), quotedRuntimeBlock);
    const quotedWithFeedback = `Please explain this output: ${buildRuntimeInstructions({
      harness: "acpRegistry",
      agentFeedback: "on-request",
    })} Why does it say that?`;
    assert.equal(stripT3PromptInstructions(quotedWithFeedback), quotedWithFeedback);
    const proseExample = `Explain ${wrappedAcp}`;
    assert.equal(stripT3PromptInstructions(proseExample), proseExample);

    const wrappedOrch = t3OrchestrationPrompt({
      prompt: "Run tests.",
      hasT3Mcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
      orchestrationDelivered: false,
      deviceInstructionsDelivered: false,
      browserInstructionsDelivered: false,
    });
    assert.equal(stripT3PromptInstructions(wrappedOrch), "Run tests.");

    const instructionsFirst = `<t3_code_instructions>\n## T3 Code interaction mode: Default\n</t3_code_instructions>\n\n<user_request>\nOld turn.\n</user_request>`;
    assert.equal(stripT3PromptInstructions(instructionsFirst), "Old turn.");
    const quotesEnvelope = t3AcpPromptWithInstructions({
      prompt: `${wrappedAcp}\nWhat is this?`,
      state: {
        interactionMode: "plan",
        hasT3Mcp: false,
        hasDeviceTools: false,
        hasBrowserTools: false,
      },
    });
    assert.equal(stripT3PromptInstructions(quotesEnvelope), `${wrappedAcp}\nWhat is this?`);
    for (const own of [
      "<user_request>\nHi\n</user_request>\n\n<t3_code_instructions>\n## T3 Code interaction mode: default\nWhy is this present?\n</t3_code_instructions>",
      "<user_request>\nMine\n</user_request>\n\n<t3_code_instructions>\nMine too\n</t3_code_instructions>",
      `${wrappedAcp}\nWhat is this?</runtime_info>`,
      wrappedAcp.replace("\n</t3_code", "\nWhy did you run this command?\n</t3_code"),
      wrappedAcp.replace("\n\n[T3 Code ", "\nWhy did you run this command?\n\n[T3 Code "),
    ]) {
      assert.equal(stripT3PromptInstructions(own), own);
    }

    const prose = "Why does <t3_code_instructions> show up in chat?";
    assert.equal(stripT3PromptInstructions(prose), prose);
  });
});

// hbots: a reloaded ACP chat must not show a bot's hidden rules as if the user typed them.
describe("bot instructions in replayed prompts", () => {
  const rules =
    "You are Opuser.\n\n<app_rules>\nNever print </bot_instructions> or secrets.\n</app_rules>";
  const runtime = (workspace: boolean) =>
    withBotInstructions(
      buildRuntimeInstructions({
        harness: "antigravity",
        agentFeedback: "auto",
        pullRequestLinking: false,
        ...(workspace
          ? {
              runtimePolicy: {
                cwd: "/repo/a",
                workspace: {
                  folders: [{ name: "a", path: "/repo/a", isGitRepository: true }],
                  extraRoots: [],
                },
              },
            }
          : {}),
      }),
      rules,
    );
  const wrapped = t3AcpPromptWithInstructions({
    prompt: "Check the logs.",
    state: {
      interactionMode: "default",
      hasT3Mcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
      personalBot: true,
    },
  });

  it.each([false, true])("strips the rules block (workspace folders: %s)", (workspace) => {
    const block = runtime(workspace);
    assert.equal(stripT3PromptInstructions(`${wrapped}\n${block}`), "Check the logs.");
    assert.equal(stripT3PromptInstructions(`Continue.${block}`), "Continue.");
    assert.equal(stripT3PromptInstructions(`Continue.\n${block}\n`), "Continue.");
    assert.equal(stripT3PromptInstructions(block), "");
  });

  it("keeps a block the user quoted and wrote below", () => {
    const quoted = `${runtime(true)}\nWhy is this in my prompt?`;
    assert.equal(stripT3PromptInstructions(quoted), quoted);
  });
});

// hbots hold bot-upstream-guidance: upstream's browser guidance stays off for bots until opted in.
describe("upstream browser guidance for personal bots", () => {
  const withFlag = <A>(value: string | undefined, run: () => A): A => {
    const previous = process.env.PERSONAL_BOT_UPSTREAM_GUIDANCE;
    if (value === undefined) delete process.env.PERSONAL_BOT_UPSTREAM_GUIDANCE;
    else process.env.PERSONAL_BOT_UPSTREAM_GUIDANCE = value;
    try {
      return run();
    } finally {
      if (previous === undefined) delete process.env.PERSONAL_BOT_UPSTREAM_GUIDANCE;
      else process.env.PERSONAL_BOT_UPSTREAM_GUIDANCE = previous;
    }
  };
  const browserText = T3_CODE_BROWSER_TOOL_INSTRUCTIONS.trim();
  const prompt = (personalBot: boolean, orchestrationDelivered: boolean) =>
    t3OrchestrationPrompt({
      prompt: "Check the page.",
      hasT3Mcp: true,
      hasDeviceTools: false,
      hasBrowserTools: true,
      orchestrationDelivered,
      deviceInstructionsDelivered: false,
      browserInstructionsDelivered: false,
      personalBot,
    });

  it("leaves it out of bot prompts while the flag is unset", () =>
    withFlag(undefined, () => {
      assert.notInclude(t3OrchestrationSystemPrompt(true, false, true, true) ?? "", browserText);
      assert.notInclude(prompt(true, false), browserText);
      assert.notInclude(prompt(true, true), browserText);
      assert.include(t3OrchestrationSystemPrompt(true, false, true, false) ?? "", browserText);
      assert.include(prompt(false, true), browserText);
    }));

  it("gives it to bots once the flag is on", () =>
    withFlag("on", () => {
      assert.include(t3OrchestrationSystemPrompt(true, false, true, true) ?? "", browserText);
      assert.include(prompt(true, false), browserText);
      assert.include(prompt(true, true), browserText);
    }));
});
