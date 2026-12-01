import type {
  PersonalBrowserInputMessage,
  PersonalDesktopModifier,
  PersonalDesktopViewInput,
} from "@t3tools/contracts";
import {
  IconArrowDown,
  IconArrowLeft,
  IconArrowRight,
  IconArrowUp,
  IconKeyboard,
  IconLock,
} from "../ui/icons";
import {
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from "react";
import {
  Keyboard,
  PanResponder,
  PixelRatio,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
  type GestureResponderEvent,
  type LayoutChangeEvent,
  type NativeSyntheticEvent,
} from "react-native";

import { holdSecureScreen } from "../platform/secureScreen";
import { SheetAction, SheetShell } from "../sheets/SheetShell";
import { tokens } from "../shell/tokens";
import {
  desktopDockPlace,
  fullScreenBackHidesKeyboard,
  liveKeyboardStep,
  liveViewPasswordOpen,
  shouldApplyFocusReport,
  type LiveKeyboardEvent,
} from "./computerScreenModel";
import {
  browserInput,
  desktopInput,
  NativeLiveView,
  type FocusChangedEvent,
  type LiveViewHandle,
  type LiveViewMode,
} from "./liveView";
import { viewportSyncMessage } from "./liveViewport";
import {
  ZOOM_FIT,
  fitPlacement,
  isZoomed,
  refitZoom,
  sameZoom,
  screenInFrame,
  screenToFrame,
  zoomLabel,
  type FitAlign,
  type Zoom,
  type ZoomSpace,
} from "./liveZoom";
import {
  LiveZoomGesture,
  zoomTouchList,
  type ZoomTouch,
  type ZoomTouchPhase,
} from "./liveZoomGesture";
import {
  DesktopGestureRecognizer,
  diffTouches,
  touchScrollWheel,
  type DesktopGestureAction,
  type DesktopTouch,
} from "./desktopGestures";
import {
  DESKTOP_MORE_KEYS,
  MODIFIER_ORDER,
  createSoftEnterFilter,
  desktopKey,
  desktopTextInputs,
  softKeyName,
  toggleSticky,
  type SoftEnterSource,
} from "./desktopKeys";
import { createPasswordShield } from "./passwordShield";
import { createWheelBatcher, type WheelBatcher, type WheelSchedule } from "./wheelBatcher";

const DEFAULT_ASPECT = 390 / 560;
const SCROLL_SLOP_PX = 8;
const TOAST_MS = 2400;
const MAX_RECONNECTS = 5;
const VIEWPORT_DEBOUNCE_MS = 250;
/** Desktop input toasts stay long enough to read; frames do not clear them. */
const DESKTOP_TOAST_MS = 4500;
/** The server takes about 40 inputs a second: drags and scrolls stay well under it. */
const DESKTOP_MOVE_MS = 40;
const DESKTOP_SCROLL_MS = 60;
const NO_MODIFIERS: ReadonlySet<PersonalDesktopModifier> = new Set();
const DROPPED_NOTICE = "Remote control ended: the connection to the PC dropped.";

const timerSchedule =
  (ms: number): WheelSchedule =>
  (run) => {
    const handle = setTimeout(run, ms);
    return () => clearTimeout(handle);
  };

export interface ComputerLiveViewHandle extends LiveViewHandle {
  /** Sends one browser input, or does nothing while the socket is closed. */
  sendInput(message: PersonalBrowserInputMessage): void;
  /** Full screen's Back: true when it only hides the phone keyboard (full screen stays). */
  backHidesKeyboard(): boolean;
}

export function ComputerLiveView({
  ref,
  mode,
  url,
  interactive,
  fullScreen,
  paused,
  attemptKey,
  syncViewport,
  onClosed,
  onNeedsURL,
  onPasswordField,
  controlWanted = false,
  onControl,
  superLabel = "Win",
}: {
  readonly ref?: Ref<ComputerLiveViewHandle>;
  readonly mode: LiveViewMode;
  readonly url: string | null;
  readonly interactive: boolean;
  readonly fullScreen: boolean;
  readonly paused: boolean;
  readonly attemptKey: number;
  /** Browser full screen in control: ask the page to lay out for this box. */
  readonly syncViewport: boolean;
  readonly onClosed?: () => void;
  readonly onNeedsURL: () => void;
  /** True while the hidden field is open for a password, false when it closes or unmounts. */
  readonly onPasswordField?: (open: boolean) => void;
  /** Desktop: the owner wants remote control on this socket; sent when it opens and on change. */
  readonly controlWanted?: boolean;
  /** Desktop: the server granted (`on`) or ended control; `detail` says why it ended. */
  readonly onControl?: (on: boolean, detail?: string) => void;
  /** Desktop: the Windows key's name on this PC ("Super" on Linux). */
  readonly superLabel?: string;
}) {
  const liveRef = useRef<LiveViewHandle>(null);
  const [box, setBox] = useState({ width: 0, height: 0 });
  const boxRef = useRef(box);
  // eslint-disable-next-line react/refs -- latest-value ref read by native callbacks
  boxRef.current = box;
  const [aspect, setAspect] = useState(DEFAULT_ASPECT);
  const [notice, setNotice] = useState<string | null>(null);
  const noticeRef = useRef<string | null>(null);
  const [gaveUp, setGaveUp] = useState(false);
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  /** When the phone keyboard last went down: full screen's Back may arrive just after. */
  const keyboardClosedAt = useRef<number | null>(null);
  const [field, setField] = useState<string>("text");
  const [keysOpen, setKeysOpen] = useState(false);
  const fieldRef = useRef<TextInput>(null);
  const keyboardOpenRef = useRef(false);
  const keyboardPinned = useRef(false);
  const fieldKind = useRef("text");
  const passwordLocked = useRef(false);
  const softEnter = useRef<((source: SoftEnterSource) => boolean) | null>(null);
  const focusWhenBuilt = useRef(false);
  const focusSeqRef = useRef(0);
  const failures = useRef(0);
  const scrollEndWanted = useRef(false);
  const metaRef = useRef<{ width: number; height: number } | null>(null);
  const interactiveRef = useRef(interactive);
  // eslint-disable-next-line react/refs -- latest-value ref read by native callbacks
  interactiveRef.current = interactive;
  const syncViewportRef = useRef(syncViewport);
  // eslint-disable-next-line react/refs -- latest-value ref read by native callbacks
  syncViewportRef.current = syncViewport;
  const liveOpenRef = useRef(false);
  const alive = useRef(true);
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const viewportTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const modeRef = useRef(mode);
  // eslint-disable-next-line react/refs -- latest-value ref read by native callbacks
  modeRef.current = mode;
  const controlWantedRef = useRef(controlWanted);
  // eslint-disable-next-line react/refs -- latest-value ref read by native callbacks
  controlWantedRef.current = controlWanted;
  const onControlRef = useRef(onControl);
  // eslint-disable-next-line react/refs -- latest-value ref read by native callbacks
  onControlRef.current = onControl;
  /** What this socket last asked for: null until it asks (a fresh socket holds nothing). */
  const controlSent = useRef<boolean | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [sticky, setSticky] = useState<ReadonlySet<PersonalDesktopModifier>>(NO_MODIFIERS);
  const stickyRef = useRef(sticky);
  const [desktopKeysOpen, setDesktopKeysOpen] = useState(false);
  const recognizerRef = useRef<DesktopGestureRecognizer | null>(null);
  const desktopTouches = useRef(new Map<number, DesktopTouch>());
  const desktopMoveRef = useRef<WheelBatcher | null>(null);
  const desktopScrollRef = useRef<WheelBatcher | null>(null);
  /** Full screen only: pinch, pan and double tap move the picture on the phone, never the laptop. */
  const zoomable = fullScreen;
  const zoomableRef = useRef(zoomable);
  // eslint-disable-next-line react/refs -- latest-value ref read by responder callbacks
  zoomableRef.current = zoomable;
  const zoomRef = useRef<Zoom>(ZOOM_FIT);
  const [zoomShown, setZoomShown] = useState<Zoom>(ZOOM_FIT);
  const alignRef = useRef<FitAlign>("center");
  /** The space the current zoom was computed for; a new box or frame refits from it. */
  const zoomSpaceRef = useRef<ZoomSpace | null>(null);
  const watchZoomRef = useRef<LiveZoomGesture | null>(null);
  const controlZoomRef = useRef<LiveZoomGesture | null>(null);
  /** A PC drag that began on the black bars: none of it reaches the laptop. */
  const dragOffPicture = useRef(false);

  const updateNotice = (next: string | null) => {
    if (noticeRef.current === next) return;
    noticeRef.current = next;
    setNotice(next);
  };

  const nextFocusSeq = () => {
    focusSeqRef.current += 1;
    return focusSeqRef.current;
  };

  const wheelBatcherRef = useRef<WheelBatcher | null>(null);
  const getWheelBatcher = (): WheelBatcher => {
    if (wheelBatcherRef.current === null) {
      wheelBatcherRef.current = createWheelBatcher((step) => {
        liveRef.current?.send(
          browserInput({
            _tag: "Wheel",
            x: step.x,
            y: step.y,
            deltaX: step.deltaX,
            deltaY: step.deltaY,
          }),
        );
      });
    }
    return wheelBatcherRef.current;
  };

  const send = (message: PersonalBrowserInputMessage) => {
    wheelBatcherRef.current?.flush();
    liveRef.current?.send(browserInput(message));
  };

  const sendKey = (key: string) => {
    if (key === "Tab" || key === "Enter") {
      send({ _tag: "Key", key, seq: nextFocusSeq() });
      return;
    }
    send({ _tag: "Key", key });
  };

  const showToast = (text: string) => setToast(text);

  /** One desktop input, after any batched scroll or drag move so the PC sees them in order. */
  const sendDesktop = (message: PersonalDesktopViewInput) => {
    desktopScrollRef.current?.flush();
    if (message._tag !== "Pointer" || message.action !== "move") desktopMoveRef.current?.flush();
    liveRef.current?.send(desktopInput(message));
  };

  const sendControl = (on: boolean) => {
    controlSent.current = on;
    liveRef.current?.send(desktopInput({ _tag: "Control", on }));
  };

  /** The armed modifiers, used up by this key or click. */
  const takeSticky = (): ReadonlySet<PersonalDesktopModifier> => {
    const held = stickyRef.current;
    if (held.size > 0) {
      stickyRef.current = NO_MODIFIERS;
      setSticky(NO_MODIFIERS);
    }
    return held;
  };

  const toggleModifier = (modifier: PersonalDesktopModifier) => {
    const next = toggleSticky(stickyRef.current, modifier);
    stickyRef.current = next;
    setSticky(next);
  };

  const pressDesktopKey = (name: string) => {
    sendDesktop({ ...desktopKey(name, takeSticky()), seq: nextFocusSeq() });
  };

  const typeDesktop = (text: string) => {
    for (const input of desktopTextInputs(text, takeSticky())) {
      const movesFocus = input._tag === "Keys" || input.text.includes("\n");
      sendDesktop(movesFocus ? { ...input, seq: nextFocusSeq() } : input);
    }
  };

  const softEnterPasses = (source: SoftEnterSource) => {
    softEnter.current ??= createSoftEnterFilter(Date.now);
    return softEnter.current(source);
  };

  /** The phone keyboard's Backspace, Enter, Tab or Esc, for whichever socket this is. */
  const pressSoftKey = (key: string) => {
    if (modeRef.current === "browser") {
      sendKey(key);
      return;
    }
    const name = softKeyName(key);
    if (name !== null) pressDesktopKey(name);
  };

  /** The box, the frame and where the frame sits: what a zoom is relative to. */
  const zoomSpace = (): ZoomSpace | null => {
    const meta = metaRef.current;
    const box = boxRef.current;
    if (meta === null || !(box.width > 0 && box.height > 0)) return null;
    return { box, frame: meta, align: alignRef.current };
  };

  /** Draws a zoom now (the native view's matrix); no React render. */
  const applyZoom = (zoom: Zoom) => {
    zoomRef.current = zoom;
    liveRef.current?.setZoom?.(zoom.scale, zoom.x, zoom.y);
  };

  /** A gesture ended (or Fit, a turn): draw it and update the Fit button. */
  const commitZoom = (zoom: Zoom) => {
    applyZoom(zoom);
    zoomSpaceRef.current = zoomSpace();
    setZoomShown((previous) => (sameZoom(previous, zoom) ? previous : zoom));
  };

  /** The box, the keyboard's place or the frame's shape changed: keep the zoom centred sensibly. */
  const refitZoomToSpace = () => {
    if (!zoomableRef.current) return;
    const after = zoomSpace();
    if (after === null) return;
    const before = zoomSpaceRef.current;
    zoomSpaceRef.current = after;
    // A pinch or pan under way carries on from the zoom drawn in the new box.
    watchZoomRef.current?.rebase();
    controlZoomRef.current?.rebase();
    if (before === null || !isZoomed(zoomRef.current)) return;
    const next = refitZoom(zoomRef.current, before, after);
    if (!sameZoom(next, zoomRef.current)) commitZoom(next);
  };

  const zoomGesture = (watch: boolean): LiveZoomGesture => {
    const holder = watch ? watchZoomRef : controlZoomRef;
    holder.current ??= new LiveZoomGesture({
      watch,
      zoom: () => zoomRef.current,
      space: zoomSpace,
      apply: applyZoom,
      settle: commitZoom,
      now: () => Date.now(),
    });
    return holder.current;
  };

  /** A box point as the frame point (zoom and fit undone), with frame units per box px. */
  const point = (x: number, y: number) => {
    const space = zoomSpace();
    return space === null ? null : screenToFrame({ x, y }, zoomRef.current, space);
  };

  /** Full screen: is this box point on the drawn picture, not the black bars or the keyboard gap? */
  const onPicture = (x: number, y: number) => {
    if (!zoomableRef.current) return true;
    const space = zoomSpace();
    return space !== null && screenInFrame({ x, y }, zoomRef.current, space);
  };

  /** A box point as the frame point the server maps onto the monitor. */
  const desktopPoint = (x: number, y: number) => {
    const meta = metaRef.current;
    const at = point(x, y);
    if (meta === null || at === null) return null;
    const round = (value: number, size: number) =>
      Math.round(Math.min(size - 0.01, Math.max(0, value)) * 100) / 100;
    return {
      x: round(at.x, meta.width),
      y: round(at.y, meta.height),
      frameWidth: meta.width,
      frameHeight: meta.height,
    };
  };

  const desktopMove = (): WheelBatcher => {
    // Only the newest point matters for a drag; the batcher keeps it and drops the rest.
    desktopMoveRef.current ??= createWheelBatcher((step) => {
      const at = desktopPoint(step.x, step.y);
      if (at !== null)
        liveRef.current?.send(desktopInput({ _tag: "Pointer", action: "move", ...at }));
    }, timerSchedule(DESKTOP_MOVE_MS));
    return desktopMoveRef.current;
  };

  const desktopScroll = (): WheelBatcher => {
    desktopScrollRef.current ??= createWheelBatcher((step) => {
      const meta = metaRef.current;
      const at = desktopPoint(step.x, step.y);
      const space = zoomSpace();
      const fit = space === null ? null : fitPlacement(space);
      if (meta === null || at === null || fit === null) return;
      // The frame as drawn now: a zoomed picture scrolls less PC per finger px.
      const scale = zoomRef.current.scale;
      const deltaX = touchScrollWheel(step.deltaX, fit.width * scale, meta.width);
      const deltaY = touchScrollWheel(step.deltaY, fit.height * scale, meta.height);
      if (deltaX === 0 && deltaY === 0) return;
      liveRef.current?.send(desktopInput({ _tag: "Scroll", ...at, deltaX, deltaY }));
    }, timerSchedule(DESKTOP_SCROLL_MS));
    return desktopScrollRef.current;
  };

  const desktopGesture = (action: DesktopGestureAction) => {
    // A reset after control ended lets go of a drag; the server already did.
    if (!interactiveRef.current) return;
    switch (action.type) {
      case "click": {
        if (!onPicture(action.x, action.y)) return;
        const at = desktopPoint(action.x, action.y);
        if (at === null) return;
        const held = takeSticky();
        sendDesktop({
          _tag: "Pointer",
          action: "click",
          ...at,
          button: action.button,
          ...(held.size > 0
            ? { modifiers: MODIFIER_ORDER.filter((modifier) => held.has(modifier)) }
            : {}),
          seq: nextFocusSeq(),
        });
        return;
      }
      case "dragStart": {
        dragOffPicture.current = !onPicture(action.x, action.y);
        if (dragOffPicture.current) return;
        const at = desktopPoint(action.x, action.y);
        if (at !== null) sendDesktop({ _tag: "Pointer", action: "down", ...at });
        return;
      }
      case "dragMove":
        if (dragOffPicture.current) return;
        desktopMove().push({ x: action.x, y: action.y, deltaX: 0, deltaY: 0 });
        return;
      case "dragEnd": {
        if (dragOffPicture.current) {
          dragOffPicture.current = false;
          return;
        }
        const at = desktopPoint(action.x, action.y);
        if (at !== null) sendDesktop({ _tag: "Pointer", action: "up", ...at, seq: nextFocusSeq() });
        return;
      }
      case "scroll":
        desktopScroll().push({ x: action.x, y: action.y, deltaX: action.dx, deltaY: action.dy });
        return;
    }
  };

  const recognizer = (): DesktopGestureRecognizer => {
    recognizerRef.current ??= new DesktopGestureRecognizer({
      emit: desktopGesture,
      now: () => Date.now(),
      setTimer: (callback, ms) => setTimeout(callback, ms),
      clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    });
    return recognizerRef.current;
  };

  /** Feeds every responder event's touches to the recognizer; a lifted finger lifts where it left. */
  const trackTouches = (event: GestureResponderEvent, phase: ZoomTouchPhase = "move") => {
    if (zoomableRef.current) {
      // Full screen: two fingers pinch and pan the picture, never click or scroll the PC.
      const list = zoomTouches(event, phase);
      const pinch = zoomGesture(false);
      if (list.length >= 2 || pinch.active) {
        // The recognizer lets go of the first finger: no click, and a drag ends where it was.
        if (desktopTouches.current.size > 0) cancelTouches();
        pinch.touches(list);
        return;
      }
    }
    const known = desktopTouches.current;
    for (const touch of event.nativeEvent.changedTouches) {
      const id = Number(touch.identifier);
      if (known.has(id)) known.set(id, { id, x: touch.locationX, y: touch.locationY });
    }
    // The fingers still down: a lifted finger Android still lists must lift, never come back as a new touch.
    diffTouches(recognizer(), known, zoomTouches(event, phase));
  };

  const zoomTouches = (event: GestureResponderEvent, phase: ZoomTouchPhase): ZoomTouch[] =>
    zoomTouchList(event.nativeEvent.touches, event.nativeEvent.changedTouches, phase);

  const cancelTouches = () => {
    const known = desktopTouches.current;
    for (const id of known.keys()) recognizerRef.current?.cancel(id);
    known.clear();
  };

  useImperativeHandle(ref, () => ({
    send: (message: string) => liveRef.current?.send(message),
    sendInput: (message: PersonalBrowserInputMessage) => send(message),
    backHidesKeyboard: () => {
      const hides = fullScreenBackHidesKeyboard({
        keyboardOpen: keyboardOpenRef.current,
        keyboardClosedAt: keyboardClosedAt.current,
        now: Date.now(),
      });
      if (!hides) return false;
      keyboardClosedAt.current = null;
      fieldRef.current?.blur();
      return true;
    },
  }));

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      wheelBatcherRef.current?.cancel();
      desktopMoveRef.current?.cancel();
      desktopScrollRef.current?.cancel();
      recognizerRef.current?.reset();
      if (retryTimer.current !== null) clearTimeout(retryTimer.current);
      if (viewportTimer.current !== null) clearTimeout(viewportTimer.current);
    };
    // eslint-disable-next-line react/exhaustive-effect-dependencies -- ref object is stable across renders
  }, []);

  useEffect(() => {
    if (notice === null) return;
    const timer = setTimeout(() => {
      noticeRef.current = null;
      setNotice(null);
    }, TOAST_MS);
    return () => clearTimeout(timer);
  }, [notice]);

  useEffect(() => {
    if (toast === null) return;
    const timer = setTimeout(() => setToast(null), DESKTOP_TOAST_MS);
    return () => clearTimeout(timer);
  }, [toast]);

  // Desktop: ask for control, or hand it back, when the screen changes its mind.
  // A socket that never asked has nothing to hand back.
  useEffect(() => {
    if (mode !== "desktop") return;
    if (controlSent.current === null && !controlWanted) return;
    if (controlSent.current === controlWanted) return;
    sendControl(controlWanted);
    // eslint-disable-next-line react/exhaustive-effect-dependencies -- sendControl reads only refs
  }, [mode, controlWanted]);

  useEffect(() => {
    liveOpenRef.current = false;
    if (retryTimer.current !== null) {
      clearTimeout(retryTimer.current);
      retryTimer.current = null;
    }
    // eslint-disable-next-line react/set-state-in-effect -- a new URL starts a fresh attempt
    setGaveUp(false);
    failures.current = 0;
    // eslint-disable-next-line react/exhaustive-effect-dependencies -- attemptKey deliberately restarts the attempt
  }, [url, attemptKey]);

  /** The page lays out for the phone only while it controls the browser. */
  const requestViewport = () => {
    const message = viewportSyncMessage({
      mode: modeRef.current,
      box: boxRef.current,
      liveOpen: liveOpenRef.current,
      syncViewport: syncViewportRef.current,
      interactive: interactiveRef.current,
      pixelRatio: PixelRatio.get(),
    });
    if (message !== null) liveRef.current?.send(message);
  };

  // Browser: resize the remote page as soon as phone control/syncViewport turns on,
  // even when the socket and layout already settled earlier.
  useEffect(() => {
    if (mode !== "browser" || !syncViewport || !interactive) return;
    requestViewport();
    // eslint-disable-next-line react/exhaustive-effect-dependencies -- requestViewport reads only refs
  }, [mode, syncViewport, interactive]);

  const liveOpened = () => {
    liveOpenRef.current = true;
    // A remounted native view starts at fit: give it the zoom the phone shows.
    applyZoom(zoomRef.current);
    requestViewport();
    if (modeRef.current !== "desktop") return;
    controlSent.current = null;
    if (controlWantedRef.current) sendControl(true);
  };

  const planViewport = () => {
    if (viewportTimer.current !== null) clearTimeout(viewportTimer.current);
    viewportTimer.current = setTimeout(requestViewport, VIEWPORT_DEBOUNCE_MS);
  };

  const frame = (event: NativeSyntheticEvent<{ width: number; height: number; scale: number }>) => {
    const next = event.nativeEvent;
    const previous = metaRef.current;
    metaRef.current = { width: next.width, height: next.height };
    if (previous === null || previous.width !== next.width || previous.height !== next.height) {
      refitZoomToSpace();
    }
    setAspect((previous) => {
      const ratio = next.width / next.height;
      return Math.abs(previous - ratio) < 0.001 ? previous : ratio;
    });
    if (noticeRef.current !== null) {
      noticeRef.current = null;
      setNotice(null);
    }
  };

  const closed = (event: NativeSyntheticEvent<{ opened: boolean }>) => {
    liveOpenRef.current = false;
    if (modeRef.current === "desktop") {
      controlSent.current = null;
      cancelTouches();
      if (interactiveRef.current) showToast(DROPPED_NOTICE);
    }
    onClosed?.();
    if (event.nativeEvent.opened) {
      failures.current = 0;
    } else {
      failures.current += 1;
      if (failures.current >= MAX_RECONNECTS) {
        setGaveUp(true);
        return;
      }
    }
    if (retryTimer.current !== null) clearTimeout(retryTimer.current);
    retryTimer.current = setTimeout(() => {
      retryTimer.current = null;
      if (alive.current) onNeedsURL();
    }, 1500);
  };

  const stepKeyboard = (event: LiveKeyboardEvent) => {
    const step = liveKeyboardStep(
      {
        open: keyboardOpenRef.current,
        pinned: keyboardPinned.current,
        field: fieldKind.current,
        passwordLocked: passwordLocked.current,
      },
      event,
    );
    keyboardPinned.current = step.pinned;
    if (step.field !== fieldKind.current) {
      fieldKind.current = step.field;
      keyboardOpenRef.current = false;
      focusWhenBuilt.current = step.command === "focus";
      setField(step.field);
      return;
    }
    if (step.command === "focus") fieldRef.current?.focus();
    if (step.command === "blur") fieldRef.current?.blur();
  };

  useEffect(() => {
    if (!focusWhenBuilt.current) return;
    focusWhenBuilt.current = false;
    fieldRef.current?.focus();
    // eslint-disable-next-line react/exhaustive-effect-dependencies -- a new field kind is a new input that needs the focus
  }, [field]);

  useEffect(() => {
    if (interactive) return;
    recognizerRef.current?.reset();
    desktopTouches.current.clear();
    desktopMoveRef.current?.cancel();
    desktopScrollRef.current?.cancel();
    stickyRef.current = NO_MODIFIERS;
    // eslint-disable-next-line react/set-state-in-effect -- modifiers armed under control do not outlive it
    setSticky(NO_MODIFIERS);
    keyboardOpenRef.current = false;
    keyboardPinned.current = liveKeyboardStep(
      { open: false, pinned: keyboardPinned.current, field: fieldKind.current },
      { kind: "released" },
    ).pinned;
    // Losing control unmounts the field without an onBlur, so password mode ends here
    // too: the next Take control starts with the plain keyboard.
    passwordLocked.current = false;
    fieldKind.current = "text";
    setField("text");
    setKeyboardOpen(false);
    // eslint-disable-next-line react/exhaustive-effect-dependencies -- only refs and setters besides interactive
  }, [interactive]);

  useEffect(() => {
    // Back and the keyboard's own arrow hide the keyboard without blurring the field.
    const subscription = Keyboard.addListener("keyboardDidHide", () => {
      if (keyboardOpenRef.current) keyboardClosedAt.current = Date.now();
      stepKeyboard({ kind: "keyboardHidden" });
    });
    return () => subscription.remove();
    // eslint-disable-next-line react/exhaustive-effect-dependencies -- stepKeyboard reads only refs
  }, []);

  const passwordOpen = interactive && liveViewPasswordOpen({ keyboardOpen, field });
  // FLAG_SECURE from the password field's focus itself (and before paint when it
  // opens without a new focus); the screen's own hold (onPasswordField) comes later.
  const [passwordShield] = useState(() => createPasswordShield(holdSecureScreen));
  useLayoutEffect(() => {
    if (passwordOpen) passwordShield.focus("password");
    else passwordShield.end();
  }, [passwordOpen, passwordShield]);
  useEffect(() => () => passwordShield.end(), [passwordShield]);
  const onPasswordFieldRef = useRef(onPasswordField);
  // eslint-disable-next-line react/refs -- latest-value ref read by the effect cleanup
  onPasswordFieldRef.current = onPasswordField;
  useEffect(() => {
    if (!passwordOpen) return;
    onPasswordFieldRef.current?.(true);
    return () => onPasswordFieldRef.current?.(false);
  }, [passwordOpen]);

  const focusChanged = (event: NativeSyntheticEvent<FocusChangedEvent>) => {
    const next = event.nativeEvent;
    if (!shouldApplyFocusReport(next.seq, focusSeqRef.current)) return;
    const reported = next.field ?? (next.password === true ? "password" : undefined);
    stepKeyboard({ kind: "focusReport", editable: next.editable, field: reported });
  };

  // The keyboard covers the bottom of the edge-to-edge Modal: the picture moves to the top.
  const fitAlign: FitAlign = fullScreen && interactive && keyboardOpen ? "top" : "center";
  useLayoutEffect(() => {
    alignRef.current = fitAlign;
    refitZoomToSpace();
    // eslint-disable-next-line react/exhaustive-effect-dependencies -- refitZoomToSpace reads only refs
  }, [fitAlign]);

  const onLayout = (event: LayoutChangeEvent) => {
    const { width, height } = event.nativeEvent.layout;
    if (width !== box.width || height !== box.height) {
      boxRef.current = { width, height };
      setBox({ width, height });
      // A turn of the phone: keep the zoom, and re-send the browser viewport in control.
      refitZoomToSpace();
      planViewport();
    }
  };

  /**
   * Browser control in full screen: a second finger turns the touch into a
   * pinch of the picture. The one-finger scroll so far ends, and no finger of
   * the pinch taps the page. True while the pinch owns the touch.
   */
  const browserPinch = (event: GestureResponderEvent, phase: ZoomTouchPhase = "move"): boolean => {
    if (!zoomableRef.current) return false;
    const list = zoomTouches(event, phase);
    const pinch = zoomGesture(false);
    if (list.length < 2 && !pinch.active) return false;
    const current = gesture.current;
    if (current !== null) {
      gesture.current = null;
      wheelBatcherRef.current?.flush();
      if (current.scrolling && scrollEndWanted.current) send({ _tag: "ScrollEnd" });
    }
    pinch.touches(list);
    return true;
  };

  const gesture = useRef<{
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    scrolling: boolean;
  } | null>(null);

  const responder = useRef(
    // eslint-disable-next-line react/refs -- the responder is created once
    PanResponder.create({
      onStartShouldSetPanResponder: () => interactiveRef.current,
      onMoveShouldSetPanResponder: () => interactiveRef.current,
      onPanResponderStart: (event) => {
        browserPinch(event);
      },
      onPanResponderEnd: (event) => {
        browserPinch(event, "end");
      },
      onPanResponderGrant: (event) => {
        if (browserPinch(event)) return;
        const { locationX, locationY } = event.nativeEvent;
        gesture.current = {
          startX: locationX,
          startY: locationY,
          lastX: locationX,
          lastY: locationY,
          scrolling: false,
        };
      },
      onPanResponderMove: (event) => {
        if (browserPinch(event)) return;
        const current = gesture.current;
        if (current === null) return;
        const { locationX, locationY } = event.nativeEvent;
        if (
          !current.scrolling &&
          Math.hypot(locationX - current.startX, locationY - current.startY) > SCROLL_SLOP_PX
        ) {
          current.scrolling = true;
        }
        if (current.scrolling) {
          const mapped = point(locationX, locationY);
          if (mapped !== null) {
            getWheelBatcher().push({
              x: mapped.x,
              y: mapped.y,
              deltaX: (current.lastX - locationX) * mapped.scaleX,
              deltaY: (current.lastY - locationY) * mapped.scaleY,
            });
          }
        }
        current.lastX = locationX;
        current.lastY = locationY;
      },
      onPanResponderRelease: (event) => {
        if (browserPinch(event, "release")) return;
        const current = gesture.current;
        gesture.current = null;
        if (current === null) return;
        const { locationX, locationY } = event.nativeEvent;
        if (current.scrolling) {
          wheelBatcherRef.current?.flush();
          if (scrollEndWanted.current) send({ _tag: "ScrollEnd" });
          return;
        }
        const mapped = point(locationX, locationY);
        if (mapped !== null && onPicture(locationX, locationY)) {
          send({
            _tag: "Pointer",
            action: "tap",
            x: mapped.x,
            y: mapped.y,
            seq: nextFocusSeq(),
          });
        }
      },
      // Full screen keeps the touch: a second finger is a pinch here, never another view's gesture.
      onPanResponderTerminationRequest: () => !zoomableRef.current,
      onPanResponderTerminate: () => {
        controlZoomRef.current?.cancel();
        const current = gesture.current;
        gesture.current = null;
        wheelBatcherRef.current?.flush();
        if (current?.scrolling === true && scrollEndWanted.current) send({ _tag: "ScrollEnd" });
      },
    }),
  ).current;

  // Control came or went (or full screen did) mid-gesture: the old responder never
  // sees the lift, so nothing it held may swallow or send the next touch.
  useEffect(() => {
    watchZoomRef.current?.cancel();
    controlZoomRef.current?.cancel();
    // eslint-disable-next-line react/exhaustive-effect-dependencies -- cancelTouches reads only refs
    cancelTouches();
    dragOffPicture.current = false;
    gesture.current = null;
  }, [interactive, fullScreen]);

  const desktopResponder = useRef(
    // eslint-disable-next-line react/refs -- the responder is created once
    PanResponder.create({
      onStartShouldSetPanResponder: () => interactiveRef.current,
      onMoveShouldSetPanResponder: () => interactiveRef.current,
      // A drag on the PC must not turn into the tab's scroll halfway through.
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: (event) => trackTouches(event),
      onPanResponderStart: (event) => trackTouches(event),
      onPanResponderMove: (event) => trackTouches(event),
      onPanResponderEnd: (event) => trackTouches(event, "end"),
      onPanResponderRelease: (event) => trackTouches(event, "release"),
      onPanResponderTerminate: () => {
        controlZoomRef.current?.cancel();
        cancelTouches();
      },
    }),
  ).current;

  /** Watching in full screen: every touch is zoom and pan; nothing reaches the laptop. */
  const watchResponder = useRef(
    // eslint-disable-next-line react/refs -- the responder is created once
    PanResponder.create({
      onStartShouldSetPanResponder: () => zoomableRef.current && !interactiveRef.current,
      onMoveShouldSetPanResponder: () => zoomableRef.current && !interactiveRef.current,
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: (event) => zoomGesture(true).touches(zoomTouches(event, "move")),
      onPanResponderStart: (event) => zoomGesture(true).touches(zoomTouches(event, "move")),
      onPanResponderMove: (event) => zoomGesture(true).touches(zoomTouches(event, "move")),
      onPanResponderEnd: (event) => zoomGesture(true).touches(zoomTouches(event, "end")),
      onPanResponderRelease: (event) => zoomGesture(true).touches(zoomTouches(event, "release")),
      onPanResponderTerminate: () => watchZoomRef.current?.cancel(),
    }),
  ).current;

  const togglePasswordLock = () => {
    const locking = fieldKind.current !== "password";
    passwordLocked.current = locking;
    keyboardPinned.current = true;
    stepKeyboard({ kind: "focusReport", editable: true, field: locking ? "password" : "text" });
    if (locking) showToast("Password mode: typing is hidden and screenshots are off.");
  };

  const shownNotice = gaveUp ? "Live view disconnected." : (notice ?? toast);

  const stage = (
    <View
      style={[
        styles.root,
        fullScreen ? styles.fullRoot : { aspectRatio: aspect },
        // The phone keyboard covers the bottom of the edge-to-edge Modal: keep the picture at the top.
        fullScreen && interactive && keyboardOpen ? styles.fullRootTop : null,
      ]}
      onLayout={onLayout}
    >
      <View style={styles.fill}>
        {url === null ? (
          <View style={styles.placeholder}>
            <Text style={styles.placeholderText}>Opening the live view…</Text>
          </View>
        ) : (
          <NativeLiveView
            ref={liveRef}
            style={styles.fill}
            url={url}
            mode={mode}
            interactive={interactive}
            fitAlign={fitAlign}
            paused={paused}
            attemptKey={attemptKey}
            onLiveOpen={liveOpened}
            onFrame={frame}
            onRejected={(event) => updateNotice(event.nativeEvent.reason)}
            onHidden={(event) => updateNotice(event.nativeEvent.reason)}
            onFocusChanged={focusChanged}
            onClosed={closed}
            onScrollEndWanted={() => {
              scrollEndWanted.current = true;
            }}
            onInputRefused={(event) => {
              if (mode === "desktop") showToast(event.nativeEvent.detail);
              else updateNotice(event.nativeEvent.detail);
            }}
            onControl={(event) => {
              const { on, detail } = event.nativeEvent;
              if (on && !controlWantedRef.current) {
                // Granted after the owner handed back: give it straight back.
                sendControl(false);
                return;
              }
              if (!on && detail !== undefined) showToast(detail);
              onControlRef.current?.(on, detail);
            }}
            onViewState={(event) => {
              if (event.nativeEvent.state === "live") updateNotice(null);
              else updateNotice(event.nativeEvent.detail ?? "The PC screen is not available.");
            }}
          />
        )}
        {interactive || zoomable ? (
          <View
            style={styles.fill}
            // eslint-disable-next-line react/refs -- the responders are created once
            {...(!interactive ? watchResponder : mode === "desktop" ? desktopResponder : responder)
              .panHandlers}
          />
        ) : null}
        {interactive ? (
          <TextInput
            key={field}
            ref={fieldRef}
            style={styles.hiddenField}
            value=""
            onFocus={() => {
              keyboardOpenRef.current = true;
              setKeyboardOpen(true);
              passwordShield.focus(field);
            }}
            onBlur={() => {
              if (keyboardOpenRef.current) keyboardClosedAt.current = Date.now();
              // This input's own kind: a replaced text field's late blur keeps the hold.
              if (field === "password") passwordShield.end();
              keyboardOpenRef.current = false;
              keyboardPinned.current = false;
              setKeyboardOpen(false);
              // The desktop's password mode lasts while its keyboard is up.
              if (mode === "desktop" && field === "password" && fieldKind.current === "password") {
                passwordLocked.current = false;
                fieldKind.current = "text";
                setField("text");
              }
            }}
            onChangeText={(text) => {
              if (text.length === 0) return;
              if (mode === "desktop") typeDesktop(text);
              else send({ _tag: "InsertText", text });
            }}
            onKeyPress={(event) => {
              const key = event.nativeEvent.key;
              if (key === "Enter" && !softEnterPasses("keyPress")) return;
              if (key === "Backspace" || key === "Enter" || key === "Tab" || key === "Escape") {
                pressSoftKey(key);
              }
            }}
            onSubmitEditing={() => {
              if (softEnterPasses("submit")) pressSoftKey("Enter");
            }}
            submitBehavior={mode === "desktop" ? "submit" : undefined}
            keyboardType={keyboardType(field)}
            secureTextEntry={field === "password"}
            autoCapitalize="none"
            autoCorrect={false}
            autoComplete="off"
            importantForAutofill="no"
            showSoftInputOnFocus
          />
        ) : null}
      </View>

      {shownNotice !== null ? (
        <View style={styles.notice}>
          <Text style={styles.noticeText} numberOfLines={3}>
            {shownNotice}
          </Text>
          {gaveUp ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                failures.current = 0;
                setGaveUp(false);
                onNeedsURL();
              }}
            >
              <Text style={styles.noticeAction}>Reconnect</Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}

      {zoomable && isZoomed(zoomShown) ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Zoomed ${zoomLabel(zoomShown)}, fit to screen`}
          onPress={() => commitZoom(ZOOM_FIT)}
          style={[
            styles.zoomChip,
            interactive && mode === "browser" ? styles.zoomChipAboveDock : null,
          ]}
        >
          <Text style={styles.zoomChipText}>{zoomLabel(zoomShown)} · Fit</Text>
        </Pressable>
      ) : null}

      {interactive && mode === "browser" ? (
        <View style={styles.dock}>
          <DockButton
            label={keyboardOpen ? "Hide keyboard" : "Show keyboard"}
            active={keyboardOpen}
            onPress={() => stepKeyboard({ kind: "toggle" })}
          >
            <IconKeyboard size={18} color={keyboardOpen ? tokens.primaryText : tokens.text} />
          </DockButton>
          <DockButton label="Page back" onPress={() => send({ _tag: "Back" })}>
            <IconArrowLeft size={18} color={tokens.text} />
          </DockButton>
          <DockButton label="Tab" onPress={() => sendKey("Tab")}>
            <Text style={styles.dockText}>Tab</Text>
          </DockButton>
          <DockButton label="Enter" onPress={() => sendKey("Enter")}>
            <Text style={styles.dockText}>Enter</Text>
          </DockButton>
          <DockButton label="More keys" onPress={() => setKeysOpen(true)}>
            <Text style={styles.dockText}>More</Text>
          </DockButton>
        </View>
      ) : null}

      <SheetShell visible={keysOpen} title="Browser keys" onClose={() => setKeysOpen(false)}>
        <SheetAction
          label="Page forward"
          detail="Go to the next page in history"
          onPress={() => {
            send({ _tag: "Forward" });
            setKeysOpen(false);
          }}
        />
        <SheetAction
          label="Reload"
          detail="Reload the page"
          onPress={() => {
            send({ _tag: "Reload" });
            setKeysOpen(false);
          }}
        />
        <SheetAction
          label="Escape"
          detail="Close a menu or dialog on the page"
          onPress={() => {
            send({ _tag: "Key", key: "Escape" });
            setKeysOpen(false);
          }}
        />
        <SheetAction
          label="Backspace"
          detail="Delete the character before the cursor"
          onPress={() => {
            send({ _tag: "Key", key: "Backspace" });
            setKeysOpen(false);
          }}
        />
      </SheetShell>
    </View>
  );

  if (mode === "browser") return stage;

  const dockPlace = desktopDockPlace({ interactive, keyboardOpen });
  const dock =
    dockPlace === "none" ? null : (
      <View style={[styles.keyBar, dockPlace === "above" ? styles.keyBarAbove : null]}>
        <View style={styles.keyRow}>
          <DockButton
            label={keyboardOpen ? "Hide keyboard" : "Show keyboard"}
            active={keyboardOpen && field !== "password"}
            onPress={() => {
              if (field === "password") togglePasswordLock();
              else stepKeyboard({ kind: "toggle" });
            }}
          >
            <IconKeyboard
              size={18}
              color={keyboardOpen && field !== "password" ? tokens.primaryText : tokens.text}
            />
          </DockButton>
          <DockButton
            label={field === "password" ? "Leave password mode" : "Type a password (hidden)"}
            active={field === "password"}
            onPress={togglePasswordLock}
          >
            <IconLock size={17} color={field === "password" ? tokens.primaryText : tokens.text} />
          </DockButton>
          <DockButton label="Escape" onPress={() => pressDesktopKey("esc")}>
            <Text style={styles.dockText}>Esc</Text>
          </DockButton>
          <DockButton label="Tab" onPress={() => pressDesktopKey("tab")}>
            <Text style={styles.dockText}>Tab</Text>
          </DockButton>
          <DockButton label="Enter" onPress={() => pressDesktopKey("enter")}>
            <Text style={styles.dockText}>Enter</Text>
          </DockButton>
          <DockButton label="More keys" onPress={() => setDesktopKeysOpen(true)}>
            <Text style={styles.dockText}>More</Text>
          </DockButton>
        </View>
        <View style={styles.keyRow}>
          {MODIFIER_ORDER.map((modifier) => {
            const label =
              modifier === "ctrl"
                ? "Ctrl"
                : modifier === "alt"
                  ? "Alt"
                  : modifier === "shift"
                    ? "Shift"
                    : superLabel;
            const armed = sticky.has(modifier);
            return (
              <DockButton
                key={modifier}
                label={`${label}, for the next key or tap`}
                active={armed}
                compact
                onPress={() => toggleModifier(modifier)}
              >
                <Text
                  style={[styles.keyText, armed ? styles.keyTextActive : null]}
                  numberOfLines={1}
                >
                  {label}
                </Text>
              </DockButton>
            );
          })}
          <DockButton label="Left arrow" compact onPress={() => pressDesktopKey("left")}>
            <IconArrowLeft size={16} color={tokens.text} />
          </DockButton>
          <DockButton label="Up arrow" compact onPress={() => pressDesktopKey("up")}>
            <IconArrowUp size={16} color={tokens.text} />
          </DockButton>
          <DockButton label="Down arrow" compact onPress={() => pressDesktopKey("down")}>
            <IconArrowDown size={16} color={tokens.text} />
          </DockButton>
          <DockButton label="Right arrow" compact onPress={() => pressDesktopKey("right")}>
            <IconArrowRight size={16} color={tokens.text} />
          </DockButton>
        </View>
      </View>
    );

  return (
    <View style={fullScreen ? styles.desktopColumn : null}>
      {dockPlace === "above" ? dock : null}
      {stage}
      {dockPlace === "below" ? dock : null}
      <SheetShell
        visible={desktopKeysOpen}
        title="Desktop keys"
        onClose={() => setDesktopKeysOpen(false)}
      >
        {DESKTOP_MORE_KEYS.map((item) => (
          <SheetAction
            key={item.keys}
            label={item.label}
            detail={item.detail}
            onPress={() => {
              takeSticky();
              sendDesktop({ _tag: "Keys", keys: item.keys, seq: nextFocusSeq() });
              setDesktopKeysOpen(false);
            }}
          />
        ))}
      </SheetShell>
    </View>
  );
}

function keyboardType(field: string) {
  switch (field) {
    case "email":
      return "email-address" as const;
    case "numeric":
    case "decimal":
      return "decimal-pad" as const;
    case "tel":
      return "phone-pad" as const;
    case "url":
      return "url" as const;
    default:
      return "default" as const;
  }
}

function DockButton({
  label,
  active = false,
  compact = false,
  onPress,
  children,
}: {
  readonly label: string;
  readonly active?: boolean;
  /** The desktop key bar's second row: eight keys in one phone-width row. */
  readonly compact?: boolean;
  readonly onPress: () => void;
  readonly children: ReactNode;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected: active }}
      onPress={onPress}
      style={[
        styles.dockButton,
        compact ? styles.dockButtonCompact : null,
        active ? styles.dockButtonActive : null,
      ]}
    >
      {children}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  root: { width: "100%", backgroundColor: "#000", position: "relative", overflow: "hidden" },
  fullRoot: { flex: 1, alignItems: "center", justifyContent: "center" },
  fullRootTop: { justifyContent: "flex-start" },
  fill: { position: "absolute", top: 0, left: 0, right: 0, bottom: 0 },
  placeholder: { flex: 1, alignItems: "center", justifyContent: "center", padding: 24 },
  placeholderText: { color: tokens.textSecondary, fontSize: 14 },
  hiddenField: { position: "absolute", width: 1, height: 1, opacity: 0, bottom: 0, left: 0 },
  notice: {
    position: "absolute",
    top: 8,
    left: 8,
    right: 8,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    borderRadius: 10,
    backgroundColor: tokens.surface,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: tokens.border,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  noticeText: { flex: 1, color: tokens.text, fontSize: 13 },
  zoomChip: {
    position: "absolute",
    right: 10,
    bottom: 10,
    minHeight: 36,
    paddingHorizontal: 14,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 18,
    backgroundColor: "rgba(15,15,14,0.88)",
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: tokens.border,
  },
  zoomChipAboveDock: { bottom: 62 },
  zoomChipText: { color: tokens.text, fontSize: 13, fontWeight: "700" },
  noticeAction: { color: tokens.text, fontSize: 13, fontWeight: "700" },
  dock: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: 0,
    flexDirection: "row",
    gap: 6,
    paddingHorizontal: 8,
    paddingVertical: 6,
    backgroundColor: "rgba(15,15,14,0.88)",
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: tokens.border,
  },
  dockButton: {
    flex: 1,
    minHeight: 40,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: tokens.border,
    backgroundColor: tokens.surface,
  },
  dockButtonActive: { backgroundColor: tokens.primary, borderColor: tokens.primary },
  dockButtonCompact: { minHeight: 36, minWidth: 0, paddingHorizontal: 0 },
  dockText: { color: tokens.text, fontSize: 13, fontWeight: "600" },
  desktopColumn: { flex: 1, width: "100%" },
  keyBar: {
    gap: 6,
    paddingHorizontal: 8,
    paddingVertical: 8,
    backgroundColor: tokens.surface,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: tokens.border,
  },
  keyBarAbove: {
    borderTopWidth: 0,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: tokens.border,
  },
  keyRow: { flexDirection: "row", gap: 4 },
  keyText: { color: tokens.text, fontSize: 12, fontWeight: "600" },
  keyTextActive: { color: tokens.primaryText },
});
