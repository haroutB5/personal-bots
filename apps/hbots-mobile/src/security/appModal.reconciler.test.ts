// A Modal is its own window: the lock hid the app's views and left an open sheet usable on top
// of the lock screen (1.68.23, "Pin chat" worked while locked).
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { act, createElement } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("react-native", async () => {
  const { createElement: h } = await import("react");
  return {
    // As React Native on Android: nothing is drawn unless `visible` is true.
    Modal: (props: Record<string, unknown>) =>
      props.visible === true ? h("Modal", props, props.children as never) : null,
  };
});

const { AppModal } = await import("./AppModal");
const { LockCoveredContext } = await import("./lockCover");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let renderer: ReactTestRenderer | null = null;
afterEach(() => {
  act(() => renderer?.unmount());
  renderer = null;
});

function tree(covered: boolean, visible: boolean) {
  return createElement(
    LockCoveredContext.Provider,
    { value: { covered, coveredNow: () => covered } },
    createElement(AppModal, { visible }, createElement("PinChat")),
  );
}
function render(covered: boolean, visible: boolean): number {
  act(() => {
    if (renderer === null) renderer = create(tree(covered, visible));
    else renderer.update(tree(covered, visible));
  });
  return renderer!.root.findAll((node) => (node.type as unknown) === "PinChat").length;
}

describe("AppModal", () => {
  it("takes an open sheet down while the lock covers the app and brings it back after", () => {
    expect(render(false, true)).toBe(1);
    expect(render(true, true)).toBe(0);
    expect(render(false, true)).toBe(1);
    expect(render(false, false)).toBe(0);
  });

  it("is the only Modal in the app, so none stays open over the lock screen", () => {
    const src = NodeURL.fileURLToPath(new URL("..", import.meta.url));
    const direct = NodeFS.readdirSync(src, { recursive: true, encoding: "utf8" })
      .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
      .filter((file) =>
        [
          ...NodeFS.readFileSync(NodePath.join(src, file), "utf8").matchAll(
            /import \{([^}]*)\} from "react-native";/g,
          ),
        ].some((match) => /\bModal\b/.test(match[1]!)),
      );
    expect(direct).toEqual([NodePath.join("security", "AppModal.tsx")]);
  });
});
