import { describe, expect, it } from "@effect/vitest";

import { DesktopCoordinateError } from "./desktopGeometry.ts";
import { DesktopKeyError } from "./desktopKeys.ts";
import {
  focusReport,
  editableRegionsReport,
  InputRateLimiter,
  isDroppableInput,
  movesFocus,
  planRemoteInput,
  REMOTE_INPUT_BACKLOG,
  remoteBacklogVerdict,
  remoteInputLane,
  type RemoteDesktopInput,
} from "./desktopRemote.ts";

/** The dev box: one 3072x1920 monitor at 200%. */
const PRIMARY = { x: 0, y: 0, width: 3072, height: 1920 };
/** The app draws it 1170x731 on a phone. */
const frame = { frameWidth: 1170, frameHeight: 731 };

describe("planRemoteInput", () => {
  it("maps a tap on the phone's frame onto the physical pixel under it", () => {
    const command = planRemoteInput(
      { _tag: "Pointer", action: "click", x: 585, y: 365, ...frame },
      PRIMARY,
    );
    expect(command.cmd).toBe("click");
    // Centre of frame pixel (585, 365): 585.5 * 3072/1170 = 1537.3, 365.5 * 1920/731 = 960.0
    expect(command.params).toMatchObject({ x: 1537, y: 960, button: "left", count: 1 });
    expect(command.params.remote).toBe(true);
  });

  it("maps a zoomed-in tap given in monitor pixels onto exactly that pixel", () => {
    // A region-aware app sends the monitor pixel under the finger with the
    // monitor's own size as the frame, whatever region it has on screen.
    const screen = { frameWidth: 3072, frameHeight: 1920 };
    for (const [x, y] of [
      [1100, 700],
      [0, 0],
      [3071, 1919],
    ] as const) {
      const command = planRemoteInput(
        { _tag: "Pointer", action: "click", x, y, ...screen },
        PRIMARY,
      );
      expect(command.params).toMatchObject({ x, y });
    }
    const offset = { x: 1920, y: 0, width: 3072, height: 1920 };
    expect(
      planRemoteInput(
        { _tag: "Scroll", x: 1100, y: 700, ...screen, deltaX: 0, deltaY: 120 },
        offset,
      ).params,
    ).toMatchObject({ x: 3020, y: 700 });
  });

  it("maps the frame's corners inside the monitor, including a monitor at a negative origin", () => {
    const left = { x: -1920, y: -200, width: 1920, height: 1080 };
    const topLeft = planRemoteInput(
      { _tag: "Pointer", action: "move", x: 0, y: 0, frameWidth: 960, frameHeight: 540 },
      left,
    );
    expect(topLeft.params).toMatchObject({ x: -1919, y: -199 });
    const bottomRight = planRemoteInput(
      { _tag: "Pointer", action: "move", x: 959.9, y: 539.9, frameWidth: 960, frameHeight: 540 },
      left,
    );
    expect(bottomRight.params).toMatchObject({ x: -1, y: 879 });
  });

  it("refuses points outside the frame rather than clamping them", () => {
    expect(() =>
      planRemoteInput({ _tag: "Pointer", action: "click", x: 1170, y: 10, ...frame }, PRIMARY),
    ).toThrow(DesktopCoordinateError);
    expect(() =>
      planRemoteInput({ _tag: "Scroll", x: 10, y: 731, ...frame, deltaX: 0, deltaY: 120 }, PRIMARY),
    ).toThrow(DesktopCoordinateError);
  });

  it("turns drags into button down and up at their points, and long presses into right clicks", () => {
    const down = planRemoteInput(
      { _tag: "Pointer", action: "down", x: 100, y: 100, ...frame },
      PRIMARY,
    );
    expect(down).toMatchObject({ cmd: "button", params: { button: "left", down: true } });
    const up = planRemoteInput(
      { _tag: "Pointer", action: "up", x: 200, y: 100, ...frame },
      PRIMARY,
    );
    expect(up).toMatchObject({ cmd: "button", params: { button: "left", down: false } });
    const right = planRemoteInput(
      { _tag: "Pointer", action: "click", x: 100, y: 100, ...frame, button: "right" },
      PRIMARY,
    );
    expect(right.params).toMatchObject({ button: "right", count: 1 });
  });

  it("holds the sticky modifiers for a click, each once, as virtual keys", () => {
    const command = planRemoteInput(
      {
        _tag: "Pointer",
        action: "click",
        x: 1,
        y: 1,
        ...frame,
        count: 2,
        modifiers: ["ctrl", "shift", "ctrl"],
      },
      PRIMARY,
    );
    expect(command.params).toMatchObject({ count: 2, modifiers: [0x11, 0x10] });
  });

  it("passes wheel deltas through in WHEEL_DELTA units, rounded", () => {
    const command = planRemoteInput(
      { _tag: "Scroll", x: 5, y: 5, ...frame, deltaX: -60.4, deltaY: 240.6 },
      PRIMARY,
    );
    expect(command).toMatchObject({ cmd: "wheel", params: { dx: -60, dy: 241, remote: true } });
  });

  it("presses one allowlisted key combination at a time", () => {
    expect(planRemoteInput({ _tag: "Keys", keys: "ctrl+c" }, PRIMARY)).toMatchObject({
      cmd: "keys",
      params: { combos: [[0x11, 0x43]], repeat: 1, remote: true },
    });
    expect(planRemoteInput({ _tag: "Keys", keys: "alt+tab" }, PRIMARY).params.combos).toEqual([
      [0x12, 0x09],
    ]);
    expect(planRemoteInput({ _tag: "Keys", keys: "win" }, PRIMARY).params.combos).toEqual([[0x5b]]);
    expect(() => planRemoteInput({ _tag: "Keys", keys: "ctrl+a delete" }, PRIMARY)).toThrow(
      DesktopKeyError,
    );
    expect(() => planRemoteInput({ _tag: "Keys", keys: "hyper+x" }, PRIMARY)).toThrow(
      DesktopKeyError,
    );
  });

  it("types text as the owner, with a timeout that grows with its length", () => {
    const command = planRemoteInput({ _tag: "Text", text: "hello" }, PRIMARY);
    expect(command).toMatchObject({ cmd: "type", params: { text: "hello", remote: true } });
    expect(command.timeoutMs).toBe(10_100);
  });

  it("only ever drops plain moves", () => {
    const inputs: RemoteDesktopInput[] = [
      { _tag: "Pointer", action: "move", x: 1, y: 1, ...frame },
      { _tag: "Pointer", action: "down", x: 1, y: 1, ...frame },
      { _tag: "Keys", keys: "enter" },
      { _tag: "Text", text: "a" },
    ];
    expect(inputs.map(isDroppableInput)).toEqual([true, false, false, false]);
  });
});

describe("remote input backlog", () => {
  const at = { x: 1, y: 1, ...frame };
  it("puts each input kind in its own lane", () => {
    const inputs: RemoteDesktopInput[] = [
      { _tag: "Pointer", action: "move", seq: 1, ...at },
      { _tag: "Pointer", action: "down", seq: 2, ...at },
      { _tag: "Pointer", action: "click", seq: 3, ...at },
      { _tag: "Pointer", action: "up", seq: 4, ...at },
      { _tag: "Scroll", deltaX: 0, deltaY: 120, ...at },
      { _tag: "Keys", keys: "enter", seq: 5 },
      { _tag: "Text", text: "hi", seq: 6 },
    ];
    expect(inputs.map(remoteInputLane)).toEqual([
      "move",
      "press",
      "press",
      "release",
      "scroll",
      "keys",
      "text",
    ]);
  });

  it("caps every lane: moves and scrolls are dropped past it, the rest refused", () => {
    for (const lane of ["scroll", "press", "release", "keys", "text"] as const) {
      const cap = REMOTE_INPUT_BACKLOG[lane];
      expect(remoteBacklogVerdict(lane, cap - 1, 0)).toBe("send");
      expect(remoteBacklogVerdict(lane, cap, 0)).toBe(lane === "scroll" ? "drop" : "refuse");
      // Other lanes waiting on the PC do not count against this one.
      expect(remoteBacklogVerdict(lane, 0, 500)).toBe("send");
    }
    // A move gives way to everything the PC has waiting, of any kind.
    expect(remoteBacklogVerdict("move", 0, REMOTE_INPUT_BACKLOG.move - 1)).toBe("send");
    expect(remoteBacklogVerdict("move", 0, REMOTE_INPUT_BACKLOG.move)).toBe("drop");
  });

  it("leaves releases more room than presses, so a held button can always be let go", () => {
    expect(REMOTE_INPUT_BACKLOG.release).toBeGreaterThan(REMOTE_INPUT_BACKLOG.press);
  });
});

describe("InputRateLimiter", () => {
  it("allows a burst, then refills at the steady rate", () => {
    let now = 0;
    const limiter = new InputRateLimiter({ capacity: 3, perSecond: 10, now: () => now });
    expect([limiter.take(), limiter.take(), limiter.take(), limiter.take()]).toEqual([
      true,
      true,
      true,
      false,
    ]);
    now = 100; // one token back
    expect([limiter.take(), limiter.take()]).toEqual([true, false]);
    now = 10_000; // never more than the burst
    expect([limiter.take(), limiter.take(), limiter.take(), limiter.take()]).toEqual([
      true,
      true,
      true,
      false,
    ]);
  });
});

describe("focus reports", () => {
  const monitor = { x: 0, y: 0, width: 3072, height: 1920 };

  it("clips editable regions on offset monitors and excludes invalid geometry and contents", () => {
    const fields = editableRegionsReport(
      {
        rects: [
          {
            x: -110,
            y: 20,
            width: 50,
            height: 30,
            password: true,
            value: "never sent",
            name: "never sent",
          },
          { x: 1000, y: 20, width: 10, height: 20 },
          { x: NaN, y: 20, width: 10, height: 20 },
          { x: 0, y: 20, width: -10, height: 20 },
        ],
      },
      { x: -100, y: 0, width: 200, height: 100 },
    );
    expect(fields).toEqual([{ rect: { x: 0, y: 0.2, width: 0.2, height: 0.3 }, password: true }]);
    expect(
      editableRegionsReport(
        { rects: Array.from({ length: 250 }, () => ({ x: 0, y: 0, width: 1, height: 1 })) },
        monitor,
      ),
    ).toHaveLength(200);
  });

  it("gives a field's rect as fractions of the monitor, clipped to it", () => {
    expect(
      focusReport(
        { editable: true, rect: { x: 248, y: 96, width: 2418, height: 48 }, control: "Edit" },
        monitor,
      ),
    ).toEqual({
      editable: true,
      rect: { x: 248 / 3072, y: 96 / 1920, width: 2418 / 3072, height: 48 / 1920 },
    });
    const clipped = focusReport(
      { editable: true, rect: { x: 62, y: 1800, width: 2280, height: 1108 } },
      monitor,
    );
    expect(clipped?.rect?.height).toBeCloseTo(120 / 1920);
    // A minimised window's field is off every monitor: no rect, still a field.
    expect(
      focusReport(
        { editable: true, rect: { x: -31988, y: -31852, width: 2280, height: 1108 } },
        monitor,
      ),
    ).toEqual({ editable: true });
  });

  it("falls back to the caret, flags passwords, and says nothing for a skipped ask", () => {
    expect(
      focusReport({ editable: true, caret: { x: 94, y: 230, width: 1, height: 34 } }, monitor)
        ?.rect,
    ).toEqual({ x: 94 / 3072, y: 230 / 1920, width: 1 / 3072, height: 34 / 1920 });
    expect(focusReport({ editable: true, password: true }, monitor)).toEqual({
      editable: true,
      password: true,
    });
    expect(
      focusReport({ editable: false, rect: { x: 0, y: 0, width: 5, height: 5 } }, monitor),
    ).toEqual({
      editable: false,
    });
    expect(focusReport({ skipped: true }, monitor)).toBeNull();
    expect(focusReport({}, monitor)).toBeNull();
  });

  it("asks after clicks, releases, keys and Enter in text, not after moves or scrolls", () => {
    const at = { x: 1, y: 1, frameWidth: 10, frameHeight: 10 };
    expect(movesFocus({ _tag: "Pointer", action: "click", ...at })).toBe(true);
    expect(movesFocus({ _tag: "Pointer", action: "up", ...at })).toBe(true);
    expect(movesFocus({ _tag: "Pointer", action: "down", ...at })).toBe(false);
    expect(movesFocus({ _tag: "Pointer", action: "move", ...at })).toBe(false);
    expect(movesFocus({ _tag: "Scroll", ...at, deltaX: 0, deltaY: 120 })).toBe(false);
    expect(movesFocus({ _tag: "Keys", keys: "tab" })).toBe(true);
    expect(movesFocus({ _tag: "Text", text: "hello" })).toBe(false);
    expect(movesFocus({ _tag: "Text", text: "hello\n" })).toBe(true);
  });
});
