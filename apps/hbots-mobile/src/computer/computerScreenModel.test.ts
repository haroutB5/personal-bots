import {
  PersonalBotId,
  ThreadId,
  type PersonalBrowserFile,
  type PersonalBrowserStatus,
  type PersonalDesktopStatus,
} from "@t3tools/contracts";
import type { ComputerActivityEvent } from "@hbots/personal-client/computer/computerContract";
import type { DriverState, SourceDriver } from "@hbots/personal-client/computer/computerDrivers";
import { describe, expect, it } from "vite-plus/test";

import {
  activeEgressPause,
  activitySheetTitle,
  browserEvents,
  browserStage,
  browserToolbar,
  computerActions,
  computerDotTone,
  computerHeader,
  computerScreenSecure,
  desktopEvents,
  desktopQueue,
  dialogButtons,
  dialogTitle,
  formatFileRow,
  fullScreenHeader,
  headerPillLabel,
  isTicketFresh,
  LIVE_VIEW_TICKET_TTL_MS,
  desktopDockPlace,
  fullScreenBackHidesKeyboard,
  KEYBOARD_BACK_GRACE_MS,
  liveKeyboardStep,
  liveViewMode,
  liveViewPasswordOpen,
  mapFramePoint,
  needsClockTick,
  inlinePaused,
  needsLiveViewTicket,
  pageAddressLabel,
  shouldApplyFocusReport,
  showBrowserToolbar,
  takeControlView,
  takeProgress,
  takeStep,
  type BrowserStage,
  type DesktopControl,
  type TakeState,
} from "./computerScreenModel";

const thread = ThreadId.make("thread-1");
const otherThread = ThreadId.make("thread-2");
const bot = PersonalBotId.make("bot-ada");

function browserStatus(overrides: Partial<PersonalBrowserStatus> = {}): PersonalBrowserStatus {
  return {
    state: "connected",
    detail: null,
    lockedByPid: null,
    controller: { _tag: "None" },
    generation: 1,
    page: null,
    helpRequest: null,
    lastAgent: null,
    viewers: 0,
    ...overrides,
  };
}

function desktopStatus(overrides: Partial<PersonalDesktopStatus> = {}): PersonalDesktopStatus {
  return {
    available: true,
    holder: null,
    waiting: [],
    lastStop: null,
    stopHotkey: "",
    ...overrides,
  };
}

function driver(
  source: "browser" | "desktop",
  state: DriverState,
  overrides: Partial<SourceDriver> = {},
): SourceDriver {
  return {
    source,
    state,
    botId: null,
    botName: null,
    threadId: null,
    since: null,
    ...overrides,
  };
}

const adaUsingBrowser = driver("browser", "using", {
  botId: "bot-ada",
  botName: "Ada",
  threadId: "thread-1",
});

const nobody = driver("browser", "none");

function event(
  overrides: Partial<ComputerActivityEvent> & Pick<ComputerActivityEvent, "id">,
): ComputerActivityEvent {
  return {
    source: "browser",
    kind: "click",
    summary: "Clicked Buy",
    status: "succeeded",
    at: "2026-11-06T10:00:00.000Z",
    threadId: "thread-1",
    botName: "Ada",
    botId: "bot-ada",
    point: null,
    chars: null,
    ...overrides,
  };
}

describe("browserStage", () => {
  it("reads an unreachable environment as offline", () => {
    expect(browserStage({ status: browserStatus(), reachable: false, loading: false })).toEqual({
      kind: "offline",
      message:
        "The laptop is offline. The browser keeps running there and reappears when it reconnects.",
    });
  });

  it("is connecting before the first status arrives, then offline", () => {
    expect(browserStage({ status: null, reachable: true, loading: true })).toEqual({
      kind: "connecting",
      message: "Connecting to the laptop.",
    });
    expect(browserStage({ status: null, reachable: true, loading: false })).toEqual({
      kind: "offline",
      message:
        "The laptop is offline. The browser keeps running there and reappears when it reconnects.",
    });
  });

  it("is starting while Brave launches", () => {
    expect(
      browserStage({
        status: browserStatus({ state: "starting" }),
        reachable: true,
        loading: false,
      }),
    ).toEqual({ kind: "starting", message: "Starting Brave on the laptop." });
  });

  it("names the pid that holds the Brave profile when the server sends one", () => {
    expect(
      browserStage({
        status: browserStatus({ state: "locked", lockedByPid: 4312 }),
        reachable: true,
        loading: false,
      }),
    ).toEqual({
      kind: "locked",
      message:
        "Brave's profile is in use by another window (pid 4312). Close it on the laptop, then take control to retry.",
    });
    expect(
      browserStage({
        status: browserStatus({ state: "locked" }),
        reachable: true,
        loading: false,
      }),
    ).toEqual({
      kind: "locked",
      message:
        "Brave's profile is in use by another window. Close it on the laptop, then take control to retry.",
    });
  });

  it("shows the crash detail, or says Brave stopped when there is none", () => {
    expect(
      browserStage({
        status: browserStatus({ state: "crashed", detail: "GPU process died" }),
        reachable: true,
        loading: false,
      }),
    ).toEqual({
      kind: "crashed",
      message: "GPU process died Take control to restart it.",
    });
    expect(
      browserStage({
        status: browserStatus({ state: "crashed" }),
        reachable: true,
        loading: false,
      }),
    ).toEqual({
      kind: "crashed",
      message: "Brave stopped. Take control to restart it.",
    });
  });

  it("offers to open the browser when it is not running", () => {
    expect(
      browserStage({
        status: browserStatus({ state: "offline" }),
        reachable: true,
        loading: false,
      }),
    ).toEqual({
      kind: "idle",
      message:
        "The browser is not running. It starts when a bot needs it, or when you take control.",
      canOpen: true,
    });
  });

  it("is live for a connected page and for a login wait", () => {
    expect(browserStage({ status: browserStatus(), reachable: true, loading: false })).toEqual({
      kind: "live",
    });
    expect(
      browserStage({
        status: browserStatus({ state: "waiting_for_login" }),
        reachable: true,
        loading: false,
      }),
    ).toEqual({ kind: "live" });
  });
});

describe("computerHeader", () => {
  const base = {
    shown: "browser" as const,
    reachable: true,
    loading: false,
    status: browserStatus(),
    desktop: desktopStatus(),
    browserDriver: nobody,
    desktopDriver: driver("desktop", "none"),
    youControl: false,
    otherDevice: false,
  };

  it("is Laptop offline before anything else", () => {
    expect(computerHeader({ ...base, reachable: false, youControl: true })).toEqual({
      text: "Laptop offline",
      tone: "idle",
    });
  });

  it("names the bot using the shown source", () => {
    expect(computerHeader({ ...base, browserDriver: adaUsingBrowser })).toEqual({
      text: "Ada is using Brave",
      tone: "live",
    });
    expect(
      computerHeader({
        ...base,
        shown: "desktop",
        browserDriver: adaUsingBrowser,
        desktopDriver: driver("desktop", "using", { botName: "Ada" }),
      }),
    ).toEqual({ text: "Ada is using the desktop", tone: "live" });
  });

  it("puts your control and another device's control ahead of the driver", () => {
    expect(computerHeader({ ...base, youControl: true })).toEqual({
      text: "You're in control",
      tone: "control",
    });
    expect(computerHeader({ ...base, otherDevice: true })).toEqual({
      text: "You're controlling it from another device",
      tone: "control",
    });
  });

  it("reports starting, crashed and locked browser states", () => {
    expect(computerHeader({ ...base, status: browserStatus({ state: "starting" }) })).toEqual({
      text: "Starting Brave…",
      tone: "pending",
    });
    expect(computerHeader({ ...base, status: browserStatus({ state: "crashed" }) })).toEqual({
      text: "Brave crashed",
      tone: "problem",
    });
    expect(computerHeader({ ...base, status: browserStatus({ state: "locked" }) })).toEqual({
      text: "Brave profile locked",
      tone: "problem",
    });
  });

  it("asks for help before it names the driver", () => {
    expect(
      computerHeader({
        ...base,
        status: browserStatus({
          helpRequest: {
            threadId: thread,
            botId: bot,
            botName: "Ada",
            reason: "A CAPTCHA is blocking the page.",
            requestedAt: "2026-11-06T10:00:00.000Z",
          },
        }),
        browserDriver: adaUsingBrowser,
      }),
    ).toEqual({ text: "Ada needs your help", tone: "review" });
  });
});

describe("computerDotTone", () => {
  it("mirrors the browser's own state", () => {
    expect(computerDotTone({ reachable: false, status: browserStatus(), loading: false })).toBe(
      "idle",
    );
    expect(computerDotTone({ reachable: true, status: null, loading: true })).toBe("pending");
    expect(
      computerDotTone({
        reachable: true,
        status: browserStatus({ state: "crashed" }),
        loading: false,
      }),
    ).toBe("problem");
    expect(computerDotTone({ reachable: true, status: browserStatus(), loading: false })).toBe(
      "live",
    );
  });
});

describe("browserToolbar", () => {
  it("shows the page title, its secure scheme and every page action", () => {
    expect(
      browserToolbar({
        status: browserStatus({
          page: { url: "https://example.com/a", title: "Example" },
        }),
        ready: true,
        inControl: true,
        reachable: true,
      }),
    ).toEqual({
      address: "https://example.com/a",
      addressLabel: "Example",
      secure: true,
      editable: true,
      canReload: true,
      canClose: true,
      canForward: true,
      canEscape: true,
    });
  });

  it("keeps the address read-only without control or a socket", () => {
    const status = browserStatus({
      page: { url: "https://example.com/a", title: "Example" },
    });
    expect(
      browserToolbar({ status, ready: false, inControl: true, reachable: true }),
    ).toMatchObject({ editable: false, canReload: false, canForward: false, canEscape: false });
    expect(
      browserToolbar({ status, ready: true, inControl: false, reachable: true }),
    ).toMatchObject({ editable: false, canReload: true });
  });

  it("falls back to the host, and refuses a scheme that is not http", () => {
    expect(
      browserToolbar({
        status: browserStatus({ page: { url: "https://news.example.com/x", title: "  " } }),
        ready: true,
        inControl: false,
        reachable: true,
      }),
    ).toMatchObject({ address: "https://news.example.com/x", addressLabel: "news.example.com" });
    expect(
      browserToolbar({
        status: browserStatus({ page: { url: "chrome-error://chromewebdata/", title: "Oops" } }),
        ready: true,
        inControl: false,
        reachable: true,
      }),
    ).toMatchObject({
      address: "",
      addressLabel: "This page didn't load",
      secure: false,
      canReload: true,
    });
  });

  it("has nothing to act on without a page", () => {
    expect(
      browserToolbar({
        status: browserStatus(),
        ready: true,
        inControl: true,
        reachable: true,
      }),
    ).toEqual({
      address: "",
      addressLabel: "No page open",
      secure: false,
      editable: true,
      canReload: false,
      canClose: true,
      canForward: false,
      canEscape: false,
    });
  });

  it("cannot close a browser on an unreachable laptop", () => {
    expect(
      browserToolbar({
        status: browserStatus(),
        ready: true,
        inControl: false,
        reachable: false,
      }).canClose,
    ).toBe(false);
  });
});

describe("pageAddressLabel", () => {
  it("says what happened instead of showing an internal error URL", () => {
    expect(pageAddressLabel(null)).toBe("No page open");
    expect(
      pageAddressLabel(browserStatus({ page: { url: "chrome-error://x", title: "Error" } })),
    ).toBe("This page didn't load");
  });
});

describe("computerActions", () => {
  const base = {
    shown: "browser" as const,
    reachable: true,
    status: browserStatus(),
    desktop: desktopStatus(),
    driver: driver("browser", "idle", { botName: "Ada", threadId: "thread-1" }),
    youShown: false,
    taking: false,
    helpOpen: false,
  };

  it("offers Take control and the close label for an idle browser", () => {
    expect(computerActions(base)).toEqual({
      canTake: true,
      takeDisabled: false,
      canHandBack: false,
      stopLabel: "Close browser",
      canStop: true,
    });
  });

  it("offers Hand back and no stop while you hold control", () => {
    expect(computerActions({ ...base, youShown: true, driver: driver("browser", "you") })).toEqual({
      canTake: false,
      takeDisabled: false,
      canHandBack: true,
      stopLabel: null,
      canStop: false,
    });
  });

  it("names the bot a stop would stop", () => {
    expect(computerActions({ ...base, driver: adaUsingBrowser })).toMatchObject({
      canStop: true,
      stopLabel: "Stop Ada",
    });
  });

  it("disables Take control while a take is in flight or the laptop is offline", () => {
    expect(computerActions({ ...base, taking: true })).toMatchObject({
      canTake: false,
      takeDisabled: true,
    });
    expect(computerActions({ ...base, reachable: false })).toMatchObject({
      takeDisabled: true,
    });
    expect(computerActions({ ...base, status: null })).toMatchObject({ takeDisabled: true });
  });

  it("disables Take control on the desktop when the server cannot drive one", () => {
    expect(
      computerActions({
        ...base,
        shown: "desktop",
        driver: driver("desktop", "none"),
        desktop: desktopStatus({ available: false }),
      }),
    ).toMatchObject({ takeDisabled: true, canStop: false, stopLabel: null });
  });
});

describe("desktopQueue", () => {
  it("puts the paused driver first and the waiting bots in line", () => {
    const queue = desktopQueue({
      browser: browserStatus({
        waiting: [{ threadId: "thread-2", botId: "bot-bea", botName: "Bea" }],
      }),
      desktop: desktopStatus({
        waiting: [{ threadId: "thread-3", botId: "bot-cle", botName: "Cle" }],
      }),
      paused: adaUsingBrowser,
    });
    expect(queue.paused).toEqual({
      threadId: "thread-1",
      botId: "bot-ada",
      botName: "Ada",
      source: "browser",
    });
    expect(queue.next).toEqual([
      { threadId: "thread-3", botId: "bot-cle", botName: "Cle", source: "desktop" },
      { threadId: "thread-2", botId: "bot-bea", botName: "Bea", source: "browser" },
    ]);
  });
});

describe("liveViewMode", () => {
  it("is live only with a reachable viewport", () => {
    expect(liveViewMode({ status: browserStatus(), reachable: true })).toBe("live");
    expect(
      liveViewMode({ status: browserStatus({ state: "waiting_for_login" }), reachable: true }),
    ).toBe("live");
    expect(liveViewMode({ status: browserStatus({ state: "starting" }), reachable: true })).toBe(
      "placeholder",
    );
    expect(liveViewMode({ status: browserStatus(), reachable: false })).toBe("placeholder");
  });
});

describe("activeEgressPause", () => {
  const pause: PersonalBrowserStatus["egressPause"] = {
    threadId: thread,
    botId: bot,
    botName: "Ada",
    sources: ["Gmail"],
    destination: "slack.com",
    requestedAt: "2026-11-06T10:00:00.000Z",
  };

  it("shows the pause for its own thread", () => {
    expect(activeEgressPause(browserStatus({ egressPause: pause }))).toEqual({
      threadId: "thread-1",
      botId: "bot-ada",
      botName: "Ada",
      sources: "Gmail",
      destination: "slack.com",
      requestedAt: "2026-11-06T10:00:00.000Z",
    });
  });

  it("hides it while another thread's help card is active", () => {
    expect(
      activeEgressPause(
        browserStatus({
          egressPause: pause,
          helpRequest: {
            threadId: otherThread,
            botId: bot,
            botName: "Bea",
            reason: "A CAPTCHA is blocking the page.",
            requestedAt: "2026-11-06T10:00:00.000Z",
          },
        }),
      ),
    ).toBeNull();
  });

  it("shows a sensitive help request as the pause when the server sends no pause", () => {
    expect(
      activeEgressPause(
        browserStatus({
          helpRequest: {
            threadId: thread,
            botId: bot,
            botName: "Ada",
            reason: "Sensitive site",
            requestedAt: "2026-11-06T10:00:00.000Z",
            kind: "sensitive",
            sources: ["Chase"],
            destination: "example.com",
          },
        }),
      ),
    ).toMatchObject({ sources: "Chase", destination: "example.com" });
  });

  it("is null when nothing is paused", () => {
    expect(activeEgressPause(browserStatus())).toBeNull();
    expect(activeEgressPause(null)).toBeNull();
  });
});

describe("activity helpers", () => {
  const browser = event({ id: "browser-1" });
  const desktop = event({ id: "desktop-1", source: "desktop", summary: "Clicked Save" });

  it("splits the two timelines", () => {
    expect(browserEvents([browser, desktop]).map((row) => row.id)).toEqual(["browser-1"]);
    expect(desktopEvents([browser, desktop]).map((row) => row.id)).toEqual(["desktop-1"]);
  });

  it("names the activity sheet the way the web does", () => {
    expect(activitySheetTitle()).toEqual({
      title: "Recent activity",
      subtitle: "Browser and desktop, newest first",
    });
  });

  it("formats a file row with its size and kind", () => {
    const file: PersonalBrowserFile = {
      id: "file-1",
      name: "shot.png",
      kind: "screenshot",
      sizeBytes: 1536,
      modifiedAt: "2026-11-06T10:00:00.000Z",
    };
    expect(formatFileRow(file)).toEqual({
      title: "shot.png",
      detail: "2 KB · screenshot",
    });
  });
});

describe("takeControlView", () => {
  const stage = (kind: BrowserStage["kind"], message = ""): BrowserStage =>
    kind === "live" ? { kind } : ({ kind, message } as BrowserStage);

  it("draws frames only when the browser is live", () => {
    expect(takeControlView({ stage: stage("live"), takeError: null, urlError: null })).toEqual({
      kind: "live",
    });
  });

  it("shows why a crashed browser did not start, with a retry", () => {
    expect(
      takeControlView({
        stage: { kind: "crashed", message: "Brave stopped. Take control to restart it." },
        takeError: null,
        urlError: null,
      }),
    ).toEqual({
      kind: "error",
      message: "Brave stopped. Take control to restart it.",
      retry: "takeControl",
    });
  });

  it("shows a refused take-control command instead of a black screen", () => {
    expect(
      takeControlView({
        stage: stage("live"),
        takeError: "Could not take the browser.",
        urlError: null,
      }),
    ).toEqual({ kind: "error", message: "Could not take the browser.", retry: "takeControl" });
  });

  it("retries the live-view URL when only the stream failed", () => {
    expect(
      takeControlView({
        stage: stage("live"),
        takeError: null,
        urlError: "Couldn't open the live view.",
      }),
    ).toEqual({ kind: "error", message: "Couldn't open the live view.", retry: "url" });
  });

  it("says what it is waiting for while the browser starts", () => {
    expect(
      takeControlView({
        stage: stage("starting", "Starting Brave on the laptop."),
        takeError: null,
        urlError: null,
      }),
    ).toEqual({ kind: "waiting", message: "Starting Brave on the laptop." });
  });
});

describe("fullScreenBackHidesKeyboard", () => {
  it("hides the keyboard instead of closing full screen while it is up", () => {
    expect(
      fullScreenBackHidesKeyboard({ keyboardOpen: true, keyboardClosedAt: null, now: 5000 }),
    ).toBe(true);
  });

  it("still counts a Back that lands just after the keyboard went down", () => {
    expect(
      fullScreenBackHidesKeyboard({ keyboardOpen: false, keyboardClosedAt: 4500, now: 5000 }),
    ).toBe(true);
    expect(
      fullScreenBackHidesKeyboard({
        keyboardOpen: false,
        keyboardClosedAt: 5000 - KEYBOARD_BACK_GRACE_MS,
        now: 5000,
      }),
    ).toBe(false);
  });

  it("closes full screen when the keyboard is down", () => {
    expect(
      fullScreenBackHidesKeyboard({ keyboardOpen: false, keyboardClosedAt: null, now: 5000 }),
    ).toBe(false);
    expect(
      fullScreenBackHidesKeyboard({ keyboardOpen: false, keyboardClosedAt: 1000, now: 5000 }),
    ).toBe(false);
  });
});

describe("desktopDockPlace", () => {
  it("has no dock while watching", () => {
    expect(desktopDockPlace({ interactive: false, keyboardOpen: false })).toBe("none");
    expect(desktopDockPlace({ interactive: false, keyboardOpen: true })).toBe("none");
  });

  it("keeps the dock under the stage until the phone keyboard opens, then above it", () => {
    expect(desktopDockPlace({ interactive: true, keyboardOpen: false })).toBe("below");
    expect(desktopDockPlace({ interactive: true, keyboardOpen: true })).toBe("above");
  });
});

describe("liveKeyboardStep", () => {
  const closed = { open: false, pinned: false, field: "text" };
  const open = { open: true, pinned: false, field: "text" };
  const pinned = { open: true, pinned: true, field: "text" };

  it.each([
    [
      "an editable report on a closed keyboard focuses it",
      closed,
      { kind: "focusReport", editable: true },
      { command: "focus", pinned: false, field: "text" },
    ],
    [
      "an editable report on an open keyboard does nothing",
      open,
      { kind: "focusReport", editable: true },
      { command: null, pinned: false, field: "text" },
    ],
    [
      "an editable report keeps a pinned keyboard pinned",
      { open: false, pinned: true, field: "text" },
      { kind: "focusReport", editable: true },
      { command: "focus", pinned: true, field: "text" },
    ],
    [
      "a non-editable report closes an unpinned keyboard",
      open,
      { kind: "focusReport", editable: false },
      { command: "blur", pinned: false, field: "text" },
    ],
    [
      "a non-editable report leaves a pinned keyboard up",
      pinned,
      { kind: "focusReport", editable: false },
      { command: null, pinned: true, field: "text" },
    ],
    [
      "an email field after a text field gets a fresh input of that kind",
      open,
      { kind: "focusReport", editable: true, field: "email" },
      { command: "focus", pinned: false, field: "email" },
    ],
    [
      "a password field after an email field gets a fresh input, not the email one",
      { open: true, pinned: false, field: "email" },
      { kind: "focusReport", editable: true, field: "password" },
      { command: "focus", pinned: false, field: "password" },
    ],
    [
      "a password field after an email field on a closed keyboard also gets a fresh input",
      { open: false, pinned: false, field: "email" },
      { kind: "focusReport", editable: true, field: "password" },
      { command: "focus", pinned: false, field: "password" },
    ],
    [
      "a password field keeps a pinned keyboard pinned",
      { open: true, pinned: true, field: "email" },
      { kind: "focusReport", editable: true, field: "password" },
      { command: "focus", pinned: true, field: "password" },
    ],
    [
      "the same kind again keeps the input and the keyboard",
      { open: true, pinned: false, field: "password" },
      { kind: "focusReport", editable: true, field: "password" },
      { command: null, pinned: false, field: "password" },
    ],
    [
      "an editable report without a kind means plain text",
      { open: true, pinned: false, field: "password" },
      { kind: "focusReport", editable: true },
      { command: "focus", pinned: false, field: "text" },
    ],
    [
      "a non-editable report keeps the input kind so a pinned keyboard is not rebuilt",
      { open: true, pinned: true, field: "password" },
      { kind: "focusReport", editable: false },
      { command: null, pinned: true, field: "password" },
    ],
    [
      "the button on a closed keyboard focuses and pins it",
      closed,
      { kind: "toggle" },
      { command: "focus", pinned: true, field: "text" },
    ],
    [
      "the button on an open keyboard blurs and unpins it",
      pinned,
      { kind: "toggle" },
      { command: "blur", pinned: false, field: "text" },
    ],
    [
      "the button on an open unpinned keyboard blurs it",
      open,
      { kind: "toggle" },
      { command: "blur", pinned: false, field: "text" },
    ],
    [
      "a plain tap with no focus report does nothing",
      closed,
      { kind: "tap" },
      { command: null, pinned: false, field: "text" },
    ],
    [
      "a plain tap leaves a pinned keyboard alone",
      pinned,
      { kind: "tap" },
      { command: null, pinned: true, field: "text" },
    ],
    [
      "losing control blurs and unpins",
      pinned,
      { kind: "released" },
      { command: "blur", pinned: false, field: "text" },
    ],
    [
      "losing control with the keyboard closed still unpins",
      { open: false, pinned: true, field: "text" },
      { kind: "released" },
      { command: "blur", pinned: false, field: "text" },
    ],
    [
      "the system hiding the keyboard blurs the still-focused field",
      open,
      { kind: "keyboardHidden" },
      { command: "blur", pinned: false, field: "text" },
    ],
    [
      "the system hiding a pinned keyboard blurs and unpins it",
      pinned,
      { kind: "keyboardHidden" },
      { command: "blur", pinned: false, field: "text" },
    ],
    [
      "a hide report with the field already blurred does nothing",
      closed,
      { kind: "keyboardHidden" },
      { command: null, pinned: false, field: "text" },
    ],
    [
      "a text report after the lock key keeps password mode, so typing stays hidden",
      { open: true, pinned: true, field: "password", passwordLocked: true },
      { kind: "focusReport", editable: true, field: "text" },
      { command: null, pinned: true, field: "password" },
    ],
    [
      "a report without a kind after the lock key keeps password mode too",
      { open: false, pinned: true, field: "password", passwordLocked: true },
      { kind: "focusReport", editable: true },
      { command: "focus", pinned: true, field: "password" },
    ],
    [
      "a password the PC reported, not locked, gives way to the next text field",
      { open: true, pinned: false, field: "password", passwordLocked: false },
      { kind: "focusReport", editable: true, field: "text" },
      { command: "focus", pinned: false, field: "text" },
    ],
  ] as const)("%s", (_name, state, event, expected) => {
    expect(liveKeyboardStep(state, event)).toEqual(expected);
  });
});

describe("takeProgress", () => {
  const idle: TakeState = { kind: "idle" };
  const pendingBrowser: TakeState = { kind: "pending", source: "browser" };
  const settledBrowser: TakeState = { kind: "settled", source: "browser" };
  const settledDesktop: TakeState = { kind: "settled", source: "desktop" };
  const off: DesktopControl = { kind: "off" };
  const takingDesktop: DesktopControl = { kind: "taking" };
  const onDesktop: DesktopControl = { kind: "on" };

  it.each([
    ["nothing requested", idle, off, "browser", false, false, false, null],
    ["a take request in flight", pendingBrowser, off, "browser", false, true, false, "browser"],
    [
      "the take landed and the status shows you",
      pendingBrowser,
      off,
      "browser",
      true,
      false,
      true,
      "browser",
    ],
    [
      "a settled take while you still control",
      settledBrowser,
      off,
      "browser",
      true,
      false,
      true,
      "browser",
    ],
    [
      "a settled take after another session took control",
      settledBrowser,
      off,
      "browser",
      false,
      false,
      false,
      "browser",
    ],
    ["a desktop take in flight", idle, takingDesktop, "desktop", false, true, false, "desktop"],
    [
      "granted desktop control is you controlling the desktop",
      idle,
      onDesktop,
      "desktop",
      false,
      false,
      true,
      "desktop",
    ],
    [
      "desktop control keeps the desktop on screen even beside a browser take",
      settledBrowser,
      onDesktop,
      "desktop",
      true,
      false,
      true,
      "desktop",
    ],
    [
      "a browser take does not make the desktop yours",
      settledBrowser,
      off,
      "desktop",
      false,
      false,
      false,
      "browser",
    ],
    [
      "a browser take in flight is not a desktop take",
      pendingBrowser,
      off,
      "desktop",
      false,
      false,
      false,
      "browser",
    ],
    [
      "a desktop TakeState never stands in for desktop control",
      settledDesktop,
      off,
      "desktop",
      false,
      false,
      false,
      null,
    ],
  ] as const)(
    "%s",
    (_name, take, desktopControl, shown, youBrowser, taking, youShown, controlSource) => {
      expect(takeProgress({ take, shown, youBrowser, desktopControl })).toEqual({
        taking,
        youShown,
        controlSource,
      });
    },
  );

  it("enables Take control after a settled take lost to another session", () => {
    const progress = takeProgress({
      take: settledBrowser,
      shown: "browser",
      youBrowser: false,
      desktopControl: off,
    });
    expect(
      computerActions({
        shown: "browser",
        reachable: true,
        status: browserStatus({ controller: { _tag: "Human", self: false } as never }),
        desktop: desktopStatus(),
        driver: { source: "browser", state: "idle", botName: null, since: null } as never,
        youShown: progress.youShown,
        taking: progress.taking,
        helpOpen: false,
      }),
    ).toMatchObject({ canTake: true, takeDisabled: false, canHandBack: false });
  });
});

describe("takeStep", () => {
  const idle: TakeState = { kind: "idle" };

  it.each([
    [
      "a request starts pending",
      idle,
      { kind: "requested", source: "browser" },
      { kind: "pending", source: "browser" },
    ],
    [
      "a landed request settles",
      { kind: "pending", source: "browser" },
      { kind: "succeeded" },
      { kind: "settled", source: "browser" },
    ],
    ["a failed request clears", { kind: "pending", source: "browser" }, { kind: "failed" }, idle],
    [
      "handing back clears a settled take",
      { kind: "settled", source: "browser" },
      { kind: "handedBack" },
      idle,
    ],
    [
      "handing back clears a pending take",
      { kind: "pending", source: "browser" },
      { kind: "handedBack" },
      idle,
    ],
    [
      "a late success after handing back does not resurrect the take",
      idle,
      { kind: "succeeded" },
      idle,
    ],
    [
      "a late failure never clears a settled take",
      { kind: "settled", source: "browser" },
      { kind: "failed" },
      { kind: "settled", source: "browser" },
    ],
    [
      "a new request replaces a settled take",
      { kind: "settled", source: "browser" },
      { kind: "requested", source: "browser" },
      { kind: "pending", source: "browser" },
    ],
  ] as const)("%s", (_name, state, event, expected) => {
    expect(takeStep(state, event)).toEqual(expected);
  });
});

describe("computerScreenSecure", () => {
  const base = { focused: true, passwordFieldOpen: false, sensitivePauseShown: false };

  it("leaves the Computer tab open to normal screenshots", () => {
    expect(computerScreenSecure(base)).toBe(false);
  });

  it("locks while the live-view password field is open", () => {
    expect(computerScreenSecure({ ...base, passwordFieldOpen: true })).toBe(true);
  });

  it("locks while a sensitive-site pause is shown", () => {
    expect(computerScreenSecure({ ...base, sensitivePauseShown: true })).toBe(true);
  });

  it("does not lock other tabs while the Computer tab is in the background", () => {
    expect(
      computerScreenSecure({ focused: false, passwordFieldOpen: true, sensitivePauseShown: true }),
    ).toBe(false);
  });
});

describe("liveViewPasswordOpen", () => {
  it("is open only while the keyboard is up for a password field", () => {
    expect(liveViewPasswordOpen({ keyboardOpen: true, field: "password" })).toBe(true);
    expect(liveViewPasswordOpen({ keyboardOpen: false, field: "password" })).toBe(false);
    expect(liveViewPasswordOpen({ keyboardOpen: true, field: "text" })).toBe(false);
    expect(liveViewPasswordOpen({ keyboardOpen: true, field: "email" })).toBe(false);
  });
});

describe("takeStep externalRelease", () => {
  it("resets a settled take back to idle while leaving pending untouched", () => {
    expect(takeStep({ kind: "settled", source: "browser" }, { kind: "externalRelease" })).toEqual({
      kind: "idle",
    });
    expect(takeStep({ kind: "pending", source: "browser" }, { kind: "externalRelease" })).toEqual({
      kind: "pending",
      source: "browser",
    });
    expect(takeStep({ kind: "idle" }, { kind: "externalRelease" })).toEqual({ kind: "idle" });
  });
});

describe("mapFramePoint", () => {
  it("maps coordinates using the fitted box and clamps out-of-bounds edges", () => {
    expect(
      mapFramePoint({
        x: 100,
        y: 200,
        box: { width: 200, height: 400 },
        frame: { width: 400, height: 800 },
      }),
    ).toEqual({ x: 200, y: 400, scaleX: 2, scaleY: 2 });

    expect(
      mapFramePoint({
        x: -25,
        y: 500,
        box: { width: 200, height: 400 },
        frame: { width: 400, height: 800 },
      }),
    ).toEqual({ x: 0, y: 800, scaleX: 2, scaleY: 2 });
  });

  it("returns null when either box or frame has zero dimensions", () => {
    expect(
      mapFramePoint({
        x: 10,
        y: 10,
        box: { width: 0, height: 400 },
        frame: { width: 400, height: 800 },
      }),
    ).toBeNull();
  });
});

describe("shouldApplyFocusReport", () => {
  it("ignores stale focus reports and accepts current or unsequenced ones", () => {
    expect(shouldApplyFocusReport(undefined, 5)).toBe(true);
    expect(shouldApplyFocusReport(5, 5)).toBe(true);
    expect(shouldApplyFocusReport(6, 5)).toBe(true);
    expect(shouldApplyFocusReport(4, 5)).toBe(false);
  });
});

describe("fullScreenHeader", () => {
  const base = {
    source: "browser" as const,
    youBrowser: false,
    taking: false,
    control: { kind: "live" } as const,
    browserDriver: nobody,
    desktopDriver: driver("desktop", "none"),
    desktopControl: { kind: "off" } as DesktopControl,
    desktopAvailable: true,
  };

  it("never shows Taking control or Hand back when watching browser passively", () => {
    expect(fullScreenHeader({ ...base, browserDriver: adaUsingBrowser })).toEqual({
      title: "Ada is browsing",
      badgeLabel: "Live",
      tone: "live",
      action: "takeControl",
    });
    expect(fullScreenHeader(base)).toEqual({
      title: "Watching Brave",
      badgeLabel: "Watch only",
      tone: "watch",
      action: "takeControl",
    });
  });

  it("shows Taking control without Hand back while take is pending, then Hand back in control", () => {
    expect(fullScreenHeader({ ...base, taking: true })).toEqual({
      title: "Taking control…",
      badgeLabel: null,
      tone: "waiting",
      action: null,
    });
    expect(fullScreenHeader({ ...base, youBrowser: true })).toEqual({
      title: "You're in control",
      badgeLabel: "Control",
      tone: "control",
      action: "handBack",
    });
  });

  it("offers Take control on the Desktop full screen while a bot works or nobody does", () => {
    expect(
      fullScreenHeader({
        ...base,
        source: "desktop",
        desktopDriver: driver("desktop", "using", { botName: "Ada" }),
      }),
    ).toEqual({
      title: "Ada · Desktop",
      badgeLabel: null,
      tone: "live",
      action: "takeControl",
    });
    expect(fullScreenHeader({ ...base, source: "desktop" })).toEqual({
      title: "Desktop",
      badgeLabel: null,
      tone: "watch",
      action: "takeControl",
    });
  });

  it("shows the desktop take pending without Hand back, then Hand back once granted", () => {
    expect(
      fullScreenHeader({ ...base, source: "desktop", desktopControl: { kind: "taking" } }),
    ).toEqual({ title: "Taking control…", badgeLabel: null, tone: "waiting", action: null });
    expect(
      fullScreenHeader({ ...base, source: "desktop", desktopControl: { kind: "on" } }),
    ).toEqual({
      title: "You're in control",
      badgeLabel: "Control",
      tone: "control",
      action: "handBack",
    });
  });

  it("stays watch only on a desktop the server cannot drive", () => {
    expect(fullScreenHeader({ ...base, source: "desktop", desktopAvailable: false })).toEqual({
      title: "Desktop",
      badgeLabel: "Watch only",
      tone: "watch",
      action: null,
    });
  });
});

describe("inline live view pause and resume", () => {
  const base = { focused: true, appActive: true, fullScreen: false };

  it("plays on the focused screen in the open app", () => {
    expect(inlinePaused(base)).toBe(false);
  });

  it("pauses when the app goes to the background and plays again on return", () => {
    expect(inlinePaused({ ...base, appActive: false })).toBe(true);
    expect(inlinePaused({ ...base, appActive: true })).toBe(false);
  });

  it("pauses on another tab and under full screen, which has its own view", () => {
    expect(inlinePaused({ ...base, focused: false })).toBe(true);
    expect(inlinePaused({ ...base, fullScreen: true })).toBe(true);
  });
});

describe("lazy live-view tickets and conditional clock", () => {
  it("mints tickets only when a stream will mount and respects 4-minute TTL", () => {
    const idle = {
      reachable: true,
      focused: true,
      appActive: true,
      fullScreen: false,
      onStage: true,
      shown: "browser" as const,
      isLive: false,
      desktopAvailable: true,
    };
    expect(needsLiveViewTicket(idle)).toBe(false);
    expect(needsLiveViewTicket({ ...idle, isLive: true })).toBe(true);
    expect(needsLiveViewTicket({ ...idle, fullScreen: true })).toBe(true);
    expect(needsLiveViewTicket({ ...idle, shown: "desktop" })).toBe(true);
    expect(needsLiveViewTicket({ ...idle, isLive: true, focused: false })).toBe(false);
    // In the background no ticket is minted; one is minted again on return.
    expect(needsLiveViewTicket({ ...idle, isLive: true, appActive: false })).toBe(false);
    expect(needsLiveViewTicket({ ...idle, fullScreen: true, appActive: false })).toBe(false);
    // The Stats tab has no stage; full screen still streams over it.
    expect(needsLiveViewTicket({ ...idle, isLive: true, onStage: false })).toBe(false);
    expect(needsLiveViewTicket({ ...idle, shown: "desktop", onStage: false })).toBe(false);
    expect(needsLiveViewTicket({ ...idle, onStage: false, fullScreen: true })).toBe(true);

    expect(isTicketFresh(null, 1_000)).toBe(false);
    expect(isTicketFresh(1_000, 1_000 + LIVE_VIEW_TICKET_TTL_MS - 1)).toBe(true);
    expect(isTicketFresh(1_000, 1_000 + LIVE_VIEW_TICKET_TTL_MS)).toBe(false);
  });

  it("only runs the 5s clock while focused, active, and showing ticking state", () => {
    const base = {
      focused: true,
      appActive: true,
      helpOpen: false,
      browserDriver: nobody,
      desktopDriver: driver("desktop", "none"),
      tapAt: null as number | null,
      now: 10_000,
    };
    expect(needsClockTick(base)).toBe(false);
    expect(needsClockTick({ ...base, helpOpen: true })).toBe(true);
    expect(needsClockTick({ ...base, browserDriver: adaUsingBrowser })).toBe(true);
    expect(needsClockTick({ ...base, tapAt: 9_000 })).toBe(true);
    expect(needsClockTick({ ...base, tapAt: 1_000 })).toBe(false);
    expect(needsClockTick({ ...base, helpOpen: true, focused: false })).toBe(false);
  });

  it("hides the browser toolbar unless the stage is live", () => {
    expect(showBrowserToolbar({ kind: "live" })).toBe(true);
    expect(showBrowserToolbar({ kind: "idle", message: "", canOpen: true })).toBe(false);
    expect(showBrowserToolbar({ kind: "offline", message: "" })).toBe(false);
    expect(showBrowserToolbar({ kind: "starting", message: "" })).toBe(false);
  });

  it("formats browser dialog titles and buttons", () => {
    expect(dialogTitle("alert")).toBe("Page message");
    expect(dialogButtons("alert")).toEqual({ confirm: "OK", cancel: null });
    expect(dialogTitle("beforeunload")).toBe("Leave page?");
    expect(dialogButtons("beforeunload")).toEqual({ confirm: "Leave", cancel: "Stay" });
  });

  it("shows Offline in the header status pill when the laptop is unreachable", () => {
    expect(headerPillLabel({ reachable: false, headerTone: "idle", dotTone: "idle" })).toBe(
      "Offline",
    );
    expect(headerPillLabel({ reachable: true, headerTone: "control", dotTone: "live" })).toBe(
      "In control",
    );
    expect(headerPillLabel({ reachable: true, headerTone: "review", dotTone: "pending" })).toBe(
      "Needs you",
    );
    expect(headerPillLabel({ reachable: true, headerTone: "live", dotTone: "live" })).toBe("Live");
    expect(headerPillLabel({ reachable: true, headerTone: "idle", dotTone: "idle" })).toBe("Idle");
  });
});
