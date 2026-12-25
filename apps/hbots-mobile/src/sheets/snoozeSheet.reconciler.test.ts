// The bot menu's Snooze sent its end time as text, and the server call refused it with
// "Schema validation failed" (Harout's 1.68.16). Every preset must send what the call accepts.
import { PersonalBotUpdateThreadsInput } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { act, createElement } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const NOW = new Date("2026-12-22T10:00:00Z").getTime();

vi.mock("react-native", () => import("../chat/testSupport/reactNativeStub"));
vi.mock("../chat/useNow", () => ({ useNow: () => NOW }));
vi.mock("./SheetShell", async () => {
  const { createElement: h } = await import("react");
  return {
    SheetShell: (props: { children?: React.ReactNode }) => h("Sheet", null, props.children),
    SheetAction: (props: Record<string, unknown>) => h("Action", props),
    SheetCancel: () => null,
  };
});

const { snoozePresets } = await import("@hbots/personal-client/bots/chatState");
const { SnoozeSheet } = await import("./SnoozeSheet");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The same encoding the call does on its way out.
const encodeInput = Schema.encodeUnknownSync(PersonalBotUpdateThreadsInput);

const sent: Array<{ input: unknown }> = [];
let renderer: ReactTestRenderer | null = null;

beforeEach(() => {
  sent.length = 0;
});
afterEach(() => {
  act(() => renderer?.unmount());
  renderer = null;
});

const presets = snoozePresets(new Date(NOW));

it("covers all four times", () => {
  expect(presets.map((preset) => preset.key)).toEqual(["hour", "evening", "tomorrow", "next-week"]);
});

it.each(presets)("$label reaches the server as a valid end time", async (preset) => {
  const onError = vi.fn();
  const onSnoozed = vi.fn();
  const native = {
    environmentId: "env",
    bots: { personalBotUpdateThreads: {} },
    client: {
      useAtomCommand: () => (request: { input: unknown }) => {
        sent.push(request);
        return Promise.resolve({ _tag: "Success" });
      },
    },
  } as unknown as Parameters<typeof SnoozeSheet>[0]["native"];
  act(() => {
    renderer = create(
      createElement(SnoozeSheet, {
        native,
        visible: true,
        threadIds: ["thread-1"],
        onClose: () => undefined,
        onSnoozed,
        onError,
      }),
    );
  });
  const action = renderer!.root
    .findAll((node) => String(node.type) === "Action")
    .find((node) => node.props.label === preset.label)!;
  await act(async () => void action.props.onPress());

  expect(sent).toHaveLength(1);
  expect(encodeInput(sent[0]!.input)).toEqual({
    threadIds: ["thread-1"],
    snoozedUntil: DateTime.formatIso(DateTime.makeUnsafe(preset.untilMs)),
  });
  expect(onSnoozed).toHaveBeenCalledOnce();
  expect(onError).not.toHaveBeenCalled();
});
