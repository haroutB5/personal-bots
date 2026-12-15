import { describe, expect, it } from "vite-plus/test";

import {
  configStreamEventForClient,
  KEYBINDING_COMMANDS_1_67,
  KEYBINDING_COMMANDS_1_68,
  KEYBINDING_COMMANDS_AFTER_1_67,
  keybindingsForClient,
  knownKeybindingCommands,
} from "./oldClientKeybindings.ts";

const OLD_PHONE = { secretReferences: true };
/** 1.68.0 and 1.68.1: they declare httpUsageLimitSources but not openKeybindingCommands. */
const PHONE_1_68 = { secretReferences: true, httpUsageLimitSources: true };
const NEW_PHONE = {
  secretReferences: true,
  httpUsageLimitSources: true,
  openKeybindingCommands: true,
};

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
    expect(keybindingsForClient(bindings, PHONE_1_68)).toBe(bindings);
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

  it("keeps script run commands for every client", () => {
    const scripts = [
      { key: "mod+1", command: "script.build.run" },
      { key: "mod+2", command: "script.not valid.run" },
    ];
    expect(keybindingsForClient(scripts, OLD_PHONE).map((b) => b.command)).toEqual([
      "script.build.run",
    ]);
  });
});

describe("keybinding commands newer than the client (any generation)", () => {
  // thread.recent.* arrived with nightly 20261215.6253, after 1.68.1.
  const withFuture = [
    { key: "mod+j", command: "terminal.toggle" },
    { key: "mod+]", command: "terminal.next" },
    { key: "ctrl+tab", command: "thread.recent.next" },
    { key: "ctrl+shift+tab", command: "thread.recent.previous" },
  ];

  it("a 1.67.x phone gets only 1.67.95's commands", () => {
    expect(keybindingsForClient(withFuture, OLD_PHONE).map((b) => b.command)).toEqual([
      "terminal.toggle",
    ]);
  });

  it("a 1.68.x phone without the flag gets only 1.68.1's commands", () => {
    expect(keybindingsForClient(withFuture, PHONE_1_68).map((b) => b.command)).toEqual([
      "terminal.toggle",
      "terminal.next",
    ]);
    const updated = {
      version: 1,
      type: "keybindingsUpdated",
      payload: { keybindings: withFuture, issues: [] },
    } as never;
    const forPhone = configStreamEventForClient(updated, PHONE_1_68) as unknown as {
      payload: { keybindings: ReadonlyArray<{ command: string }> };
    };
    expect(forPhone.payload.keybindings.map((b) => b.command)).toEqual([
      "terminal.toggle",
      "terminal.next",
    ]);
  });

  it("a client that declares openKeybindingCommands gets every command", () => {
    expect(knownKeybindingCommands(NEW_PHONE)).toBeNull();
    expect(keybindingsForClient(withFuture, NEW_PHONE)).toBe(withFuture);
    const snapshot = {
      version: 1,
      type: "snapshot",
      config: { keybindings: withFuture, issues: [] },
    } as never;
    expect(configStreamEventForClient(snapshot, NEW_PHONE)).toBe(snapshot);
  });

  it("the frozen lists are 1.67.95 (89) and 1.68.1 (94)", () => {
    expect(KEYBINDING_COMMANDS_1_67.size).toBe(89);
    expect(KEYBINDING_COMMANDS_1_68.size).toBe(94);
    for (const command of KEYBINDING_COMMANDS_AFTER_1_67) {
      expect(KEYBINDING_COMMANDS_1_67.has(command)).toBe(false);
    }
  });
});
