import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { describe, expect, it } from "vite-plus/test";

const SOURCE = NodeFS.readFileSync(
  NodePath.join(NodeURL.fileURLToPath(new URL(".", import.meta.url)), "ComputerLiveView.tsx"),
  "utf8",
);

function openingTag(text: string, tag: string): string {
  const start = text.search(new RegExp(`<${tag}\\s`));
  expect(start).toBeGreaterThanOrEqual(0);
  const end = text.indexOf("/>", start);
  return text.slice(start, end + 2);
}

describe("ComputerLiveView keyboard wiring", () => {
  it("rebuilds the hidden field for each reported field kind so a password never inherits the email flags", () => {
    expect(openingTag(SOURCE, "TextInput")).toContain("key={field}");
    expect(openingTag(SOURCE, "TextInput")).toContain('secureTextEntry={field === "password"}');
  });

  it("ends password mode when control ends, since the field unmounts without a blur", () => {
    const reset = SOURCE.slice(SOURCE.indexOf("if (interactive) return;"));
    const body = reset.slice(0, reset.indexOf("}, [interactive]);"));
    expect(body).toContain("passwordLocked.current = false;");
    expect(body).toContain('fieldKind.current = "text";');
    expect(body).toContain('setField("text");');
  });

  it("passes the phone keyboard's Enter through one filter from both the key press and the submit", () => {
    const tag = openingTag(SOURCE, "TextInput");
    expect(tag).toContain('softEnterPasses("keyPress")');
    expect(tag).toContain('softEnterPasses("submit")');
  });

  it("renders the desktop dock above the stage while the keyboard is open, below it otherwise", () => {
    const column = SOURCE.slice(
      SOURCE.indexOf("<View style={fullScreen ? styles.desktopColumn : null}>"),
    );
    const order = [
      '{dockPlace === "above" ? dock : null}',
      "{stage}",
      '{dockPlace === "below" ? dock : null}',
    ];
    const at = order.map((part) => column.indexOf(part));
    expect(at.every((index) => index >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(SOURCE).toContain("desktopDockPlace({ interactive, keyboardOpen })");
  });

  it("gives the hidden text field a ref so the app can focus it", () => {
    expect(openingTag(SOURCE, "TextInput")).toContain("ref={fieldRef}");
  });

  it("lets only the field's own focus events open the keyboard state", () => {
    expect(SOURCE.match(/setKeyboardOpen\(true\)/g)).toHaveLength(1);
    expect(SOURCE).not.toContain("setKeyboardOpen((");
    expect(SOURCE).toMatch(
      /onFocus=\{\(\) => \{\s*keyboardOpenRef\.current = true;\s*setKeyboardOpen\(true\);/,
    );
    expect(SOURCE).toContain("active={keyboardOpen}");
  });

  it("tells liveKeyboardStep when back or the keyboard's own arrow hides the keyboard", () => {
    expect(SOURCE).toContain('Keyboard.addListener("keyboardDidHide"');
    expect(SOURCE).toContain('kind: "keyboardHidden"');
  });

  it("lets the address bar keep what is typed: it follows the page, not each keystroke", () => {
    const screen = NodeFS.readFileSync(
      NodePath.join(NodeURL.fileURLToPath(new URL(".", import.meta.url)), "ComputerScreen.tsx"),
      "utf8",
    );
    expect(screen).toMatch(/setAddress\(toolbar\.address\);\s*\}, \[toolbar\.address\]\);/);
    expect(screen).not.toMatch(/\[toolbar\.address, address\]/);
  });

  it("routes the dock button and the server's focus report through liveKeyboardStep", () => {
    expect(SOURCE).toContain('kind: "toggle"');
    expect(SOURCE).toContain('kind: "focusReport"');
  });
});
