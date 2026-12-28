import {
  Animated,
  BackHandler,
  PanResponder,
  Pressable,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from "react-native";
import { AppModal } from "../security/AppModal";
import { LockCoveredContext } from "../security/lockCover";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { IconX } from "../ui/icons";
import { useContext, useEffect, useId, useLayoutEffect, useRef } from "react";
import type { PropsWithChildren } from "react";

import { useSheetMotion } from "../motion/useSheetMotion";
import { useWindowTouch } from "../motion/useWindowTouch";
import { useNativeBackBlocker } from "../shell/nativeBackRuntime";
import { tokens } from "../shell/tokens";
import { useKeyboardInset } from "../platform/useKeyboardInset";
import { useInlineSheetRegistry } from "./InlineSheetHost";

function settleBack(translateY: Animated.Value) {
  Animated.spring(translateY, {
    toValue: 0,
    useNativeDriver: true,
    bounciness: 0,
    speed: 24,
  }).start();
}

export function SheetShell({
  visible,
  title,
  onClose,
  onBack,
  children,
  inline = false,
}: PropsWithChildren<{
  readonly visible: boolean;
  readonly title: string;
  readonly onClose: () => void;
  /** The hardware Back press, when it has a step before closing; defaults to `onClose`. */
  readonly onBack?: () => void;
  /** Render inside the screen instead of a Modal: text fields keep their taps above the IME. */
  readonly inline?: boolean;
}>) {
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const host = useInlineSheetRegistry();
  const sheetId = useId();
  const keyboard = useKeyboardInset(inline && visible);
  const motion = useSheetMotion(visible);
  const attachRoot = useWindowTouch(motion.closing, motion.mounted);
  const visibleRef = useRef(visible);
  // A Modal gets Back from its own window. An inline sheet asks for it, or Back closes the page
  // under it; the chat's native Back is held off meanwhile. The lock screen's Back comes first.
  const { covered } = useContext(LockCoveredContext);
  const takesBack = inline && visible && !covered;
  const handleBack = useRef(onClose);
  useNativeBackBlocker(takesBack);
  useEffect(() => {
    handleBack.current = onBack ?? onClose;
  });
  useEffect(() => {
    if (!takesBack) return;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      handleBack.current();
      return true;
    });
    return () => subscription.remove();
  }, [takesBack]);
  // eslint-disable-next-line react/refs -- the animated value is created once
  const translateY = useRef(new Animated.Value(0)).current;
  const responder = useRef(
    // eslint-disable-next-line react/refs -- the responder is created once
    PanResponder.create({
      // The handle claims the touch when it starts: the move-time ask never reached it on Android
      // (1.67.87), so a drag down did nothing. It holds only the grabber, so nothing else wants it.
      onStartShouldSetPanResponder: () => true,
      onPanResponderTerminationRequest: () => false,
      onMoveShouldSetPanResponder: (_event, gesture) =>
        Math.abs(gesture.dy) > 6 && Math.abs(gesture.dy) > Math.abs(gesture.dx),
      onPanResponderMove: (_event, gesture) => {
        translateY.setValue(Math.max(0, gesture.dy));
      },
      onPanResponderRelease: (_event, gesture) => {
        if (gesture.dy > 80) {
          onClose();
          requestAnimationFrame(() => {
            if (visibleRef.current) settleBack(translateY);
          });
          return;
        }
        settleBack(translateY);
      },
      onPanResponderTerminate: () => {
        settleBack(translateY);
      },
    }),
  ).current;
  useLayoutEffect(() => {
    visibleRef.current = visible;
    if (visible) translateY.setValue(0);
  }, [visible, translateY]);
  const content = (
    <>
      <View
        ref={inline ? undefined : attachRoot}
        collapsable={false}
        pointerEvents={motion.closing ? "none" : "auto"}
        style={styles.root}
      >
        <Animated.View pointerEvents="none" style={[styles.backdrop, motion.backdropStyle]} />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Close"
          style={styles.backdropHit}
          onPress={onClose}
        />
        <Animated.View
          style={[
            styles.sheet,
            {
              paddingBottom: Math.max(insets.bottom, 12) + keyboard.padding,
              maxHeight: Math.round(height * 0.9),
              opacity: motion.panelStyle.opacity,
              transform: [{ translateY }, ...motion.panelStyle.transform],
            },
          ]}
        >
          {/* eslint-disable-next-line react/refs -- pan handlers are stable for the component lifetime */}
          <View style={styles.dragZone} {...responder.panHandlers}>
            <View style={styles.grabber} />
          </View>
          <View style={styles.header}>
            <Text style={styles.title} numberOfLines={2} maxFontSizeMultiplier={1.3}>
              {title}
            </Text>
            <Pressable
              onPress={onClose}
              accessibilityRole="button"
              accessibilityLabel="Close"
              style={styles.close}
            >
              <IconX size={22} color={tokens.textSecondary} strokeWidth={1.75} />
            </Pressable>
          </View>
          <View style={styles.body}>{children}</View>
        </Animated.View>
      </View>
    </>
  );
  const inlineElement =
    inline && motion.mounted ? (
      <View
        style={styles.inlineRoot}
        pointerEvents={motion.closing ? "none" : "auto"}
        onLayout={keyboard.onLayout}
      >
        {content}
      </View>
    ) : null;
  useLayoutEffect(() => {
    if (!inline || host === null) return;
    host(sheetId, inlineElement);
  });
  useLayoutEffect(() => {
    if (host === null) return;
    return () => host(sheetId, null);
  }, [host, sheetId]);
  if (inline) {
    if (host !== null) return null;
    return inlineElement;
  }
  return (
    <AppModal
      visible={motion.mounted}
      transparent
      animationType="none"
      statusBarTranslucent
      navigationBarTranslucent
      onRequestClose={onBack ?? onClose}
    >
      {content}
    </AppModal>
  );
}

export function SheetAction({
  label,
  detail,
  danger = false,
  disabled = false,
  onPress,
  accessibilityLabel,
  testID,
}: {
  readonly label: string;
  readonly detail?: string | undefined;
  readonly danger?: boolean;
  readonly disabled?: boolean;
  readonly onPress: () => void;
  readonly accessibilityLabel?: string;
  readonly testID?: string;
}) {
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      testID={testID}
      android_ripple={{ color: "rgba(255,255,255,0.08)" }}
      style={({ pressed }) => [
        styles.row,
        pressed ? styles.rowPressed : null,
        disabled ? styles.rowDisabled : null,
      ]}
    >
      <View style={styles.rowText}>
        <Text
          style={[styles.rowLabel, danger ? styles.dangerText : null]}
          maxFontSizeMultiplier={1.6}
        >
          {label}
        </Text>
        {detail !== undefined ? (
          <Text style={styles.rowDetail} maxFontSizeMultiplier={1.6}>
            {detail}
          </Text>
        ) : null}
      </View>
    </Pressable>
  );
}

export function SheetCancel({ onPress }: { readonly onPress: () => void }) {
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel="Cancel"
      style={styles.cancel}
    >
      <Text style={styles.cancelText} maxFontSizeMultiplier={1.6}>
        Cancel
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, justifyContent: "flex-end" },
  inlineRoot: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    justifyContent: "flex-end",
    zIndex: 20,
    elevation: 20,
  },
  backdrop: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: tokens.scrim,
  },
  backdropHit: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
  },
  sheet: {
    zIndex: 10,
    elevation: 10,
    backgroundColor: tokens.surface,
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: tokens.border,
    paddingTop: 8,
  },
  dragZone: { minHeight: 20, justifyContent: "center" },
  grabber: {
    alignSelf: "center",
    width: 36,
    height: 4,
    borderRadius: 999,
    backgroundColor: tokens.borderStrong,
  },
  header: {
    minHeight: 52,
    paddingHorizontal: 16,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  title: { flex: 1, color: tokens.text, fontSize: 18, lineHeight: 24, fontWeight: "700" },
  close: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
  body: { paddingHorizontal: 12, paddingBottom: 4 },
  row: {
    minHeight: 52,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 12,
    justifyContent: "center",
  },
  rowPressed: { backgroundColor: "rgba(255,255,255,0.06)" },
  rowDisabled: { opacity: 0.4 },
  rowText: { gap: 2 },
  rowLabel: { color: tokens.text, fontSize: 16, lineHeight: 22, fontWeight: "500" },
  rowDetail: { color: tokens.textSecondary, fontSize: 14, lineHeight: 19 },
  dangerText: { color: tokens.danger },
  cancel: {
    minHeight: 50,
    marginTop: 4,
    borderRadius: 12,
    alignItems: "center",
    justifyContent: "center",
  },
  cancelText: { color: tokens.text, fontSize: 16, fontWeight: "500" },
});
