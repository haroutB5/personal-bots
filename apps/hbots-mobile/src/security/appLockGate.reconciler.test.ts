// An Alert is its own window: "Sign out this phone?" stayed usable on top of the lock screen.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import { act, createElement, type ComponentType } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const lock = { covered: false, locked: false };
const dismissAlerts = vi.fn();
vi.mock("react-native", () => ({ StyleSheet: { create: (s: unknown) => s }, View: "View" }));
vi.mock("../platform/secureStorage", () => ({ dismissAlerts }));
vi.mock("../screens/LockScreen", () => ({ LockScreen: "LockScreen" }));
vi.mock("../shell/tokens", () => ({ tokens: {} }));
vi.mock("../voice/VoiceCallProvider", () => ({
  useCallLockLine: () => null,
  useCallSession: () => null,
}));
vi.mock("./useAppLock", () => ({
  useAppLock: () => ({
    ...lock,
    noScreenLock: false,
    unlock: () => undefined,
    coveredNow: () => lock.covered,
  }),
}));

const { AppLockGate } = await import("./AppLockGate");
// The child goes in as a createElement argument, which the prop type does not see.
const Gate = AppLockGate as ComponentType<{ onSignOut: () => void }>;

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let renderer: ReactTestRenderer | null = null;
afterEach(() => {
  act(() => renderer?.unmount());
  renderer = null;
});

function render(covered: boolean): void {
  lock.covered = covered;
  lock.locked = covered;
  const tree = createElement(Gate, { onSignOut: () => undefined }, createElement("Chat"));
  act(() => {
    if (renderer === null) renderer = create(tree);
    else renderer.update(tree);
  });
}

describe("AppLockGate", () => {
  it("closes an open alert each time the lock covers the app, and only then", () => {
    render(false);
    expect(dismissAlerts).toHaveBeenCalledTimes(0);
    render(true);
    expect(dismissAlerts).toHaveBeenCalledTimes(1);
    render(false);
    expect(dismissAlerts).toHaveBeenCalledTimes(1);
    render(true);
    expect(dismissAlerts).toHaveBeenCalledTimes(2);
  });

  it("looks the alert up by the tag this React Native gives it", () => {
    const reactNative = NodePath.dirname(
      NodeModule.createRequire(import.meta.url).resolve("react-native/package.json"),
    );
    const tagIn = (file: string, name: string) =>
      new RegExp(`${name}[^=]*= "([^"]+)"`).exec(NodeFS.readFileSync(file, "utf8"))?.[1];
    const theirs = tagIn(
      NodePath.join(
        reactNative,
        "ReactAndroid/src/main/java/com/facebook/react/modules/dialog/DialogModule.kt",
      ),
      "const val FRAGMENT_TAG",
    );
    const ours = tagIn(
      NodePath.join(
        import.meta.dirname,
        "../../modules/hbots-secure/android/src/main/java/expo/modules/hbotssecure/HbotsSecureModule.kt",
      ),
      "const val ALERT_TAG",
    );
    expect(theirs).toBeTruthy();
    expect(ours).toBe(theirs);
  });
});
