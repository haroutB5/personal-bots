import { useState, type ReactNode } from "react";

/**
 * The text of a field in an inline sheet on a page with an InlineSheetHost. The host draws the
 * sheet one commit after its owner, so a field fed straight from the owner's state is handed the
 * text from before the last key first, and React Native writes that back: quick typing lost
 * letters ("Gemini test" became "Gini test"). Here the text changes together with the field.
 */
export function SheetText({
  value,
  onChangeText,
  children,
}: {
  readonly value: string;
  readonly onChangeText: (text: string) => void;
  readonly children: (text: string, onChangeText: (text: string) => void) => ReactNode;
}) {
  const [text, setText] = useState(value);
  // The owner's own changes (a reset, a prefill) still reach the field.
  const [seen, setSeen] = useState(value);
  if (value !== seen) {
    setSeen(value);
    setText(value);
  }
  return children(text, (next) => {
    setText(next);
    onChangeText(next);
  });
}
