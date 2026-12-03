import { act, createElement } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

/** The bridge to the native "bots working" notice around a background suspension. */

const appState = vi.hoisted(() => ({
  currentState: "active",
  listeners: [] as Array<(state: string) => void>,
}));
const notify = vi.hoisted(() => ({
  setWorking: vi.fn(),
  clearWorking: vi.fn(),
  attachWorking: vi.fn(),
}));
const threads = vi.hoisted(() => ({ view: { status: "loading" } as unknown }));

vi.mock("react-native", () => ({
  AppState: {
    get currentState() {
      return appState.currentState;
    },
    addEventListener: (_event: string, listener: (state: string) => void) => {
      appState.listeners.push(listener);
      return { remove: () => undefined };
    },
  },
}));
vi.mock("../notifications/nativeNotify", () => ({ nativeNotify: notify }));
vi.mock("./useWorkingThreads", () => ({ useWorkingThreads: () => threads.view }));

const { WorkingBridge } = await import("./WorkingBridge");
const { resetPerfOffForTest, setPerfOff } = await import("../perfFlags");
const { HEARTBEAT_MS } = await import("./workingFeed");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const working = {
  status: "ready",
  threads: [{ threadId: "t1", botId: "b1", botName: "Juno", state: "working" }],
  notes: new Map<string, string>(),
};

const connection = { connected: true };
const native = { readConnection: () => connection } as never;

let tree: ReactTestRenderer | null = null;

function mount() {
  act(() => {
    tree = create(createElement(WorkingBridge, { native }));
  });
}

function setAppState(state: string) {
  appState.currentState = state;
  act(() => {
    for (const listener of appState.listeners) listener(state);
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  appState.currentState = "active";
  appState.listeners.length = 0;
  connection.connected = true;
  threads.view = working;
  notify.setWorking.mockClear();
  notify.clearWorking.mockClear();
  notify.attachWorking.mockClear();
});

afterEach(() => {
  act(() => tree?.unmount());
  tree = null;
  resetPerfOffForTest();
  vi.useRealTimers();
});

describe("working bridge (android-background-suspend)", () => {
  it("on open, removes a notice an earlier process left before it posts the live list", () => {
    mount();
    expect(notify.attachWorking).toHaveBeenCalledTimes(1);
    expect(notify.setWorking).toHaveBeenCalledWith([{ botId: "b1", name: "Juno" }]);
  });

  it("back on screen, removes the not-live notice and sends the unchanged list again", () => {
    mount();
    setAppState("background");
    notify.setWorking.mockClear();
    setAppState("active");
    expect(notify.attachWorking).toHaveBeenCalledTimes(2);
    expect(notify.setWorking).toHaveBeenCalledTimes(1);
  });

  it("sends nothing while the socket is closed, then the list once it is open again", () => {
    mount();
    setAppState("background");
    connection.connected = false;
    setAppState("active");
    notify.setWorking.mockClear();
    act(() => vi.advanceTimersByTime(HEARTBEAT_MS));
    expect(notify.setWorking).not.toHaveBeenCalled();
    connection.connected = true;
    act(() => vi.advanceTimersByTime(HEARTBEAT_MS));
    expect(notify.setWorking).toHaveBeenCalledWith([{ botId: "b1", name: "Juno" }]);
  });

  it("with the switch off, keeps the 1.67.82 heartbeat and never asks native to attach", () => {
    setPerfOff(["android-background-suspend"]);
    mount();
    setAppState("background");
    connection.connected = false;
    setAppState("active");
    notify.setWorking.mockClear();
    act(() => vi.advanceTimersByTime(HEARTBEAT_MS));
    expect(notify.setWorking).toHaveBeenCalledTimes(1);
    expect(notify.attachWorking).not.toHaveBeenCalled();
  });

  it("back on screen while the socket reopens, a run that ends then still clears the notice", () => {
    mount();
    setAppState("background");
    connection.connected = false;
    setAppState("active");
    threads.view = { ...working, threads: [] };
    act(() => tree?.update(createElement(WorkingBridge, { native })));
    expect(notify.clearWorking).toHaveBeenCalledTimes(1);
  });

  it("clears the notice when the last run ends", () => {
    mount();
    threads.view = { ...working, threads: [] };
    act(() => tree?.update(createElement(WorkingBridge, { native })));
    expect(notify.clearWorking).toHaveBeenCalledTimes(1);
  });
});
