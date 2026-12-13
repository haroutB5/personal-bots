import { useLayoutEffect, useMemo, useState } from "react";
import {
  Animated,
  Image,
  PanResponder,
  StyleSheet,
  Text,
  View,
  type GestureResponderEvent,
  type LayoutChangeEvent,
  type NativeTouchEvent,
} from "react-native";

import { tokens } from "../shell/tokens";
import {
  IDENTITY_ZOOM,
  containedSize,
  doubleTapZoom,
  initialZoom,
  panZoom,
  pinchZoom,
  stepZoom,
  type Point,
  type Size,
  type ZoomState,
} from "./zoomMath";

const DOUBLE_TAP_MS = 300;
const TAP_SLOP = 10;
const DOUBLE_TAP_SLOP = 40;
const ZOOM_ACTIONS = [
  { name: "zoomIn", label: "Zoom in" },
  { name: "zoomOut", label: "Zoom out" },
  { name: "reset", label: "Show the whole image" },
];

type Gesture =
  | { readonly kind: "none" }
  | { readonly kind: "pan"; readonly start: ZoomState; readonly origin: Point; moved: boolean }
  | {
      readonly kind: "pinch";
      readonly start: ZoomState;
      readonly startFocal: Point;
      readonly startDistance: number;
    };

function touchPoints(event: GestureResponderEvent): ReadonlyArray<NativeTouchEvent> {
  return event.nativeEvent.touches;
}

/**
 * The preview's image: pinch to zoom, drag to pan once zoomed, double-tap to switch between the
 * whole image and a close view. A tall, narrow image opens at its full width from the top.
 * The image view itself ignores touches, so every location is relative to the box.
 */
export function ZoomableImage({
  uri,
  accessibilityLabel,
  height,
}: {
  readonly uri: string;
  readonly accessibilityLabel: string;
  readonly height: number;
}) {
  const [box, setBox] = useState<Size>({ width: 0, height });
  const [natural, setNatural] = useState<Size | null>(null);
  const content = useMemo(
    () => (natural === null ? { width: 0, height: 0 } : containedSize(box, natural)),
    [box, natural],
  );
  // One controller per mounted image: it owns the animated values and the gesture state, so the
  // responder it builds is stable and never reads React state.
  const [controller] = useState(() => new ZoomController());

  // The first view is placed once the box and the image's own size are both known, and again if
  // either changes (a rotation, a new image).
  useLayoutEffect(() => {
    controller.setGeometry(box, content);
  }, [controller, box, content]);

  const onLayout = (event: LayoutChangeEvent) => {
    const { width, height: measured } = event.nativeEvent.layout;
    if (width !== box.width || measured !== box.height) setBox({ width, height: measured });
  };

  return (
    <View>
      <View
        style={[styles.box, { height }]}
        onLayout={onLayout}
        accessibilityRole="image"
        accessibilityLabel={accessibilityLabel}
        accessibilityHint="Pinch to zoom, double-tap to switch between the whole image and a close view"
        accessibilityActions={ZOOM_ACTIONS}
        onAccessibilityAction={(event) => {
          const action = event.nativeEvent.actionName;
          if (action === "zoomIn" || action === "zoomOut" || action === "reset") {
            controller.step(action);
          }
        }}
        {...controller.responder.panHandlers}
      >
        <Animated.View
          pointerEvents="none"
          style={[
            StyleSheet.absoluteFill,
            styles.center,
            {
              transform: [
                { translateX: controller.translate.x },
                { translateY: controller.translate.y },
                { scale: controller.scale },
              ],
            },
          ]}
        >
          <Image
            source={{ uri }}
            style={
              content.width > 0
                ? { width: content.width, height: content.height }
                : StyleSheet.absoluteFill
            }
            resizeMode="contain"
            onLoad={(event) => {
              const source = event.nativeEvent.source;
              if (source !== undefined && source.width > 0 && source.height > 0) {
                setNatural({ width: source.width, height: source.height });
              }
            }}
          />
        </Animated.View>
      </View>
      <Text style={styles.hint}>Pinch to zoom · double-tap to fit</Text>
    </View>
  );
}

/** Gesture state and the animated transform for one zoomable image. */
class ZoomController {
  readonly scale = new Animated.Value(1);
  readonly translate = new Animated.ValueXY({ x: 0, y: 0 });
  private zoom: ZoomState = IDENTITY_ZOOM;
  private gesture: Gesture = { kind: "none" };
  private lastTap: { at: number; point: Point } | null = null;
  private box: Size = { width: 0, height: 0 };
  private content: Size = { width: 0, height: 0 };

  readonly responder = PanResponder.create({
    // A touch is claimed at once so a double tap registers. At the whole-image view a one-finger drag
    // has nothing to pan, so the sheet may take it over; once zoomed, or mid-pinch, it may not.
    onStartShouldSetPanResponder: () => true,
    onMoveShouldSetPanResponder: (event) => touchPoints(event).length >= 2 || this.zoom.scale > 1,
    onShouldBlockNativeResponder: () => this.zoom.scale > 1,
    onPanResponderTerminationRequest: () => this.zoom.scale <= 1 && this.gesture.kind !== "pinch",
    onPanResponderGrant: (event) => this.begin(event),
    onPanResponderMove: (event) => this.move(event),
    onPanResponderRelease: (event) => this.finish(event),
    onPanResponderTerminate: () => {
      this.gesture = { kind: "none" };
    },
  });

  /** Zoom in, zoom out or back to the first view, for a screen reader's actions. */
  step(action: "zoomIn" | "zoomOut" | "reset"): void {
    const { box, content } = this;
    if (content.width <= 0) return;
    const next =
      action === "reset"
        ? initialZoom(box, content)
        : stepZoom(this.zoom, action === "zoomIn" ? 2 : 0.5, box, content);
    this.apply(next, true);
  }

  setGeometry(box: Size, content: Size): void {
    this.box = box;
    this.content = content;
    if (content.width <= 0) return;
    this.apply(initialZoom(box, content), false);
  }

  private apply(next: ZoomState, animate: boolean): void {
    this.zoom = next;
    if (!animate) {
      this.scale.setValue(next.scale);
      this.translate.setValue({ x: next.x, y: next.y });
      return;
    }
    Animated.parallel([
      Animated.spring(this.scale, { toValue: next.scale, useNativeDriver: true, bounciness: 0 }),
      Animated.spring(this.translate, {
        toValue: { x: next.x, y: next.y },
        useNativeDriver: true,
        bounciness: 0,
      }),
    ]).start();
  }

  private begin(event: GestureResponderEvent): void {
    const touch = touchPoints(event)[0];
    this.gesture =
      touch === undefined
        ? { kind: "none" }
        : {
            kind: "pan",
            start: this.zoom,
            origin: { x: touch.pageX, y: touch.pageY },
            moved: false,
          };
  }

  private move(event: GestureResponderEvent): void {
    const touches = touchPoints(event);
    const { box, content } = this;
    if (content.width <= 0) return;
    if (touches.length >= 2) {
      const focal = midpoint(touches, box);
      const distance = spread(touches);
      const current = this.gesture;
      if (current.kind !== "pinch") {
        this.gesture = {
          kind: "pinch",
          start: this.zoom,
          startFocal: focal,
          startDistance: distance,
        };
        return;
      }
      this.apply(
        pinchZoom({
          start: current.start,
          startFocal: current.startFocal,
          focal,
          ratio: current.startDistance > 0 ? distance / current.startDistance : 1,
          box,
          content,
        }),
        false,
      );
      return;
    }
    const touch = touches[0];
    if (touch === undefined) return;
    const current = this.gesture;
    if (current.kind !== "pan") {
      // A finger lifted off a pinch: carry on as a drag from here.
      this.gesture = {
        kind: "pan",
        start: this.zoom,
        origin: { x: touch.pageX, y: touch.pageY },
        moved: true,
      };
      return;
    }
    const delta = { x: touch.pageX - current.origin.x, y: touch.pageY - current.origin.y };
    if (Math.abs(delta.x) > TAP_SLOP || Math.abs(delta.y) > TAP_SLOP) current.moved = true;
    if (current.start.scale > 1) this.apply(panZoom(current.start, delta, box, content), false);
  }

  private finish(event: GestureResponderEvent): void {
    const current = this.gesture;
    this.gesture = { kind: "none" };
    if (current.kind !== "pan" || current.moved) {
      this.lastTap = null;
      return;
    }
    const { box, content } = this;
    const point = {
      x: event.nativeEvent.locationX - box.width / 2,
      y: event.nativeEvent.locationY - box.height / 2,
    };
    const now = Date.now();
    const previous = this.lastTap;
    if (
      previous !== null &&
      now - previous.at < DOUBLE_TAP_MS &&
      Math.abs(previous.point.x - point.x) < DOUBLE_TAP_SLOP &&
      Math.abs(previous.point.y - point.y) < DOUBLE_TAP_SLOP
    ) {
      this.lastTap = null;
      if (content.width > 0) {
        this.apply(doubleTapZoom({ current: this.zoom, tap: point, box, content }), true);
      }
      return;
    }
    this.lastTap = { at: now, point };
  }
}

function midpoint(touches: ReadonlyArray<NativeTouchEvent>, box: Size): Point {
  const a = touches[0]!;
  const b = touches[1]!;
  return {
    x: (a.locationX + b.locationX) / 2 - box.width / 2,
    y: (a.locationY + b.locationY) / 2 - box.height / 2,
  };
}

function spread(touches: ReadonlyArray<NativeTouchEvent>): number {
  const a = touches[0]!;
  const b = touches[1]!;
  return Math.hypot(a.pageX - b.pageX, a.pageY - b.pageY);
}

const styles = StyleSheet.create({
  box: {
    width: "100%",
    overflow: "hidden",
    borderRadius: 12,
    backgroundColor: tokens.bg,
  },
  center: { alignItems: "center", justifyContent: "center" },
  hint: {
    color: tokens.textTertiary,
    fontSize: 12,
    lineHeight: 17,
    textAlign: "center",
    paddingTop: 6,
  },
});
