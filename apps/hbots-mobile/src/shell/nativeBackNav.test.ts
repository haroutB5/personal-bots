// Native Back against React Navigation's real StackRouter (review P1): a chat tapped before the
// late onDismissed must open. Chat has no getId, so navigate("Chat", B) used to rewrite the
// leaving route's params and the late onDismissed then popped B with it.
import * as NodeModule from "node:module";

import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  createNativeBackGate,
  popLeavingRoute,
  setNativeBackSettler,
  settleNativeBack,
} from "./nativeBack";
import { openChat } from "./openChat";

vi.mock("../personal/chatPress", () => ({
  onChatPress: () => undefined,
  pressChat: (_threadId: string, open: () => void) => open(),
}));

// The router React Navigation runs (@react-navigation/routers via native -> core).
const local = NodeModule.createRequire(import.meta.url);
const fromNative = NodeModule.createRequire(local.resolve("@react-navigation/native/package.json"));
const fromCore = NodeModule.createRequire(
  fromNative.resolve("@react-navigation/core/package.json"),
);
const routers = fromCore("@react-navigation/routers") as typeof import("@react-navigation/native");

interface Route {
  readonly key: string;
  readonly name: string;
  readonly params?: { readonly threadId?: string };
}
interface StackState {
  readonly key: string;
  readonly index: number;
  readonly routes: readonly Route[];
}
interface Action {
  readonly type: string;
  readonly payload?: object;
  readonly source?: string;
  readonly target?: string;
}

const routeNames = ["Tabs", "Chat"];
const options = { routeNames, routeParamList: {}, routeGetIdList: {} };

/** One stack navigator and the native ScreenStack beneath it, with the probe's view tags. */
function world(nativeModule: "current" | "06184f2feaf9") {
  const router = routers.StackRouter({});
  let state = router.getInitialState(options) as unknown as StackState;
  // useOnAction: an action aimed at this navigator that the router refuses is dropped, not bubbled.
  const dispatch = (action: Action) => {
    const next = router.getStateForAction(state as never, action as never, options);
    if (next !== null) state = next as unknown as StackState;
  };
  const navigation = { getState: () => state, dispatch };
  let pending: number | null = null;
  const sent: Array<number | null> = [];
  const gate = createNativeBackGate({
    setNativeBack: (tag) => void sent.push(tag),
    ...(nativeModule === "current"
      ? {
          takeNativePop: () => {
            const tag = pending;
            pending = null;
            return tag;
          },
        }
      : {}),
  });
  setNativeBackSettler(gate.settle);
  const tags = new Map<string, number>();
  let nextTag = 40;

  const top = () => state.routes[state.index]!;
  return {
    gate,
    sent,
    get state() {
      return state;
    },
    /** What useNativeBackTarget does for the focused chat. */
    focusChat(): Route {
      const route = top();
      const tag = (nextTag += 1);
      tags.set(route.key, tag);
      gate.setTarget(Symbol(route.key), tag, () => popLeavingRoute(navigation, route.key));
      return route;
    },
    /** HbotsWindowModule.onBack on the UI thread: dismissFromContainer, then pendingPop. */
    nativeBack(route: Route) {
      pending = tags.get(route.key)!;
    },
    /** The module's onNativeBack event reaching JS. */
    nativeBackEvent() {
      gate.settle();
    },
    /** ScreenFragment.onDestroy -> native-stack's onDismissed for `route`, after the slide. */
    dismissed(route: Route) {
      const active = state.routes.slice(0, state.index + 1);
      if (active.some((candidate) => candidate.key === route.key)) {
        dispatch({ ...routers.StackActions.pop(1), source: route.key, target: state.key });
      }
    },
    /**
     * A second Back reaching JS: our listener (handled when it settles a native pop), then React
     * Navigation's own (goBack if it can).
     */
    jsBack(): boolean {
      if (settleNativeBack()) return true;
      if (state.index === 0) return false;
      dispatch(routers.CommonActions.goBack());
      return true;
    },
    openChat(threadId: string) {
      openChat(
        { navigate: (name, params) => dispatch(routers.CommonActions.navigate(name, params)) },
        { botId: "bot", threadId },
      );
    },
    shown: () => state.routes.map((route) => `${route.name}:${route.params?.threadId ?? ""}`),
  };
}

describe("native Back keeps React Navigation's stack in step", () => {
  beforeEach(() => setNativeBackSettler(() => false));

  it("opens a chat tapped right after Back, before onDismissed (failed on 06184f2feaf9)", () => {
    const app = world("current");
    app.openChat("A");
    const a = app.focusChat();
    app.nativeBack(a);
    app.openChat("B");
    app.dismissed(a);
    expect(app.shown()).toEqual(["Tabs:", "Chat:B"]);
    expect(app.state.routes.some((route) => route.key === a.key)).toBe(false);
  });

  it("reproduces the bug with 06184f2feaf9's native side: B never opens", () => {
    const app = world("06184f2feaf9");
    app.openChat("A");
    const a = app.focusChat();
    app.nativeBack(a);
    app.openChat("B");
    app.dismissed(a);
    expect(app.shown()).toEqual(["Tabs:"]);
  });

  it("drops the chat as soon as the pop's event reaches JS, and ignores the late onDismissed", () => {
    const app = world("current");
    app.openChat("A");
    const a = app.focusChat();
    app.nativeBack(a);
    app.nativeBackEvent();
    expect(app.shown()).toEqual(["Tabs:"]);
    app.openChat("B");
    app.dismissed(a);
    expect(app.shown()).toEqual(["Tabs:", "Chat:B"]);
  });

  it("opens the same chat again when it is tapped during its own slide", () => {
    const app = world("current");
    app.openChat("A");
    const a = app.focusChat();
    app.nativeBack(a);
    app.openChat("A");
    app.dismissed(a);
    expect(app.shown()).toEqual(["Tabs:", "Chat:A"]);
    expect(app.state.routes[1]!.key).not.toBe(a.key);
  });

  it("takes a second Back during the slide, pops only once and keeps the app open", () => {
    const app = world("current");
    app.openChat("A");
    const a = app.focusChat();
    app.nativeBack(a);
    // Settling the leaving chat handles it: it never falls through to Android's default.
    expect(app.jsBack()).toBe(true);
    app.dismissed(a);
    expect(app.shown()).toEqual(["Tabs:"]);
    // Once the slide is over, Back from Tabs falls through as before (Tabs' own handler).
    expect(app.jsBack()).toBe(false);
  });

  it("keeps a chat pushed above the leaving one when onDismissed comes late", () => {
    const app = world("current");
    app.openChat("A");
    const a = app.focusChat();
    app.nativeBack(a);
    app.openChat("B");
    const b = app.focusChat();
    app.dismissed(a);
    app.nativeBack(b);
    app.nativeBackEvent();
    app.dismissed(b);
    expect(app.shown()).toEqual(["Tabs:"]);
  });

  it("tells the native side nothing new after the pop, and names the next chat again", () => {
    const app = world("current");
    app.openChat("A");
    const a = app.focusChat();
    app.nativeBack(a);
    app.nativeBackEvent();
    app.openChat("B");
    app.focusChat();
    expect(app.sent).toEqual([41, 42]);
  });
});
