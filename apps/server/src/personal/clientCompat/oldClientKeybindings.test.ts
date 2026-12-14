import { describe, expect, it } from "vite-plus/test";

import {
  configStreamEventForClient,
  KEYBINDING_COMMANDS_AFTER_1_67,
  keybindingsForClient,
} from "./oldClientKeybindings.ts";

const OLD_PHONE = { secretReferences: true };
const NEW_PHONE = { secretReferences: true, httpUsageLimitSources: true };

const bindings = [
  { key: "mod+j", command: "terminal.toggle" },
  { key: "mod+]", command: "terminal.next" },
  { key: "mod+shift+enter", command: "composer.sendAndNextThread" },
];

describe("keybindings for clients built before 1.68.0", () => {
  it("drops only the commands a 1.67.x client cannot decode", () => {
    expect(keybindingsForClient(bindings, OLD_PHONE).map((b) => b.command)).toEqual([
      "terminal.toggle",
    ]);
    expect(keybindingsForClient(bindings, NEW_PHONE)).toBe(bindings);
    const known = bindings.slice(0, 1);
    expect(keybindingsForClient(known, OLD_PHONE)).toBe(known);
  });

  it("filters config snapshots and keybinding updates on the stream", () => {
    const snapshot = {
      version: 1,
      type: "snapshot",
      config: { keybindings: bindings, issues: [] },
    } as never;
    const filtered = configStreamEventForClient(snapshot, OLD_PHONE) as unknown as {
      config: { keybindings: ReadonlyArray<{ command: string }> };
    };
    expect(filtered.config.keybindings.map((b) => b.command)).toEqual(["terminal.toggle"]);
    expect(configStreamEventForClient(snapshot, NEW_PHONE)).toBe(snapshot);

    const updated = {
      version: 1,
      type: "keybindingsUpdated",
      payload: { keybindings: bindings, issues: [] },
    } as never;
    const updatedForOld = configStreamEventForClient(updated, OLD_PHONE) as unknown as {
      payload: { keybindings: ReadonlyArray<{ command: string }> };
    };
    expect(updatedForOld.payload.keybindings.map((b) => b.command)).toEqual(["terminal.toggle"]);
  });

  it("lists exactly the commands 1.68.0 added", () => {
    expect([...KEYBINDING_COMMANDS_AFTER_1_67].toSorted()).toEqual([
      "chat.citeSelection",
      "composer.sendAndNextThread",
      "terminal.next",
      "terminal.previous",
      "thread.popout",
    ]);
  });
});
