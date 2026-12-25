import type { Ref } from "react";
import { ScrollView, StyleSheet, View, type ScrollViewProps } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useKeyboardInset } from "./useKeyboardInset";

/**
 * The scrolling body of a page that holds text boxes. The window is edge to edge, so the
 * keyboard covers it instead of resizing it. This ends the scroll view at the keyboard, and
 * Android then scrolls the focused box and its cursor into the part that is left.
 */
export function KeyboardScrollView({
  ref,
  style,
  ...props
}: ScrollViewProps & { readonly ref?: Ref<ScrollView> }) {
  const insets = useSafeAreaInsets();
  const keyboard = useKeyboardInset();
  return (
    <View
      style={[
        styles.frame,
        style,
        // The keyboard's height leaves out the navigation bar it also covers.
        keyboard.padding > 0 ? { paddingBottom: keyboard.padding + insets.bottom } : null,
      ]}
      onLayout={keyboard.onLayout}
    >
      <ScrollView keyboardShouldPersistTaps="handled" {...props} ref={ref} />
    </View>
  );
}

const styles = StyleSheet.create({ frame: { flex: 1 } });
