/**
 * hbots hold keybindings-old-clients (hbots-compat:keybinding-allowlist).
 *
 * Each client generation gets only the keybinding commands its build knows:
 *
 * - declares `openKeybindingCommands` (from 1.68.2): every command. It
 *   decodes keybindings with ForwardCompatibleArray and drops any command it
 *   does not know, so upstream can add commands freely.
 * - declares `httpUsageLimitSources` only (1.68.0 and 1.68.1): the 1.68.1
 *   commands. Those builds already drop unknown commands in RPC responses
 *   (upstream #40490), so this is a second guard for phones nobody updated.
 * - neither (1.67.x and older): the 1.67.95 commands. Their
 *   ForwardCompatibleArray lost its recovery in the RPC wire codec, so one
 *   unknown command rejected the whole server config: a 1.67.95 phone retried
 *   getConfig forever and never opened a chat ("Loading chat", 1.68.0).
 *
 * The lists are frozen snapshots of `STATIC_KEYBINDING_COMMANDS` in those
 * releases. Never add to them: a new upstream command reaches only clients
 * that declare `openKeybindingCommands`. The daily upstream sync checks for
 * the marker above and treats new keybinding commands as filtered when it is
 * present.
 */
import type { ServerConfigStreamEvent } from "@t3tools/contracts";

import type { SettingsClient } from "../../serverSettings.ts";

/** `STATIC_KEYBINDING_COMMANDS` in 1.67.95's contracts (742faf8563). */
const COMMANDS_1_67_95 = [
  "workspace.focusNext",
  "workspace.focusPrevious",
  "sidebar.toggle",
  "navigation.back",
  "navigation.forward",
  "terminal.toggle",
  "terminal.split",
  "terminal.splitVertical",
  "terminal.new",
  "terminal.close",
  "rightPanel.toggle",
  "rightPanel.new",
  "threadPanel.toggle",
  "rightPanel.toggleMaximized",
  "rightPanel.close",
  "view.reopenClosed",
  "pullRequest.copyNumber",
  "diff.toggle",
  "preview.toggle",
  "preview.refresh",
  "preview.focusUrl",
  "preview.zoomIn",
  "preview.zoomOut",
  "preview.resetZoom",
  "preview.find",
  "commandPalette.toggle",
  "filePicker.toggle",
  "projectSearch.toggle",
  "usage.open",
  "theme.select",
  "appearance.cycle",
  "themeEditor.toggle",
  "composer.stash",
  "composer.sendAlternate",
  "composer.sendBackground",
  "composer.sendAndNewThread",
  "composer.dictation",
  "composer.host",
  "composer.cycleHost",
  "composer.effort",
  "composer.increaseEffort",
  "composer.decreaseEffort",
  "composer.mode",
  "composer.workspace",
  "composer.previousWorktree",
  "composer.branch",
  "chat.new",
  "chat.newLocal",
  "chat.newWithoutProject",
  "chat.find",
  "editor.openFavorite",
  "usage.cost",
  "usage.tokens",
  "usage.limits",
  "usage.period.day",
  "usage.period.week",
  "usage.period.month",
  "usage.period.quarter",
  "modelPicker.toggle",
  "modelPicker.previousProvider",
  "modelPicker.nextProvider",
  "modelPicker.jump.1",
  "modelPicker.jump.2",
  "modelPicker.jump.3",
  "modelPicker.jump.4",
  "modelPicker.jump.5",
  "modelPicker.jump.6",
  "modelPicker.jump.7",
  "modelPicker.jump.8",
  "modelPicker.jump.9",
  "thread.stop",
  "thread.steerQueuedMessage",
  "thread.editQueuedMessage",
  "thread.previous",
  "thread.next",
  "thread.copyReference",
  "thread.settle",
  "thread.pin",
  "thread.regenerateTitle",
  "thread.undo",
  "thread.jump.1",
  "thread.jump.2",
  "thread.jump.3",
  "thread.jump.4",
  "thread.jump.5",
  "thread.jump.6",
  "thread.jump.7",
  "thread.jump.8",
  "thread.jump.9",
] as const;

/** Keybinding commands in 1.68.0's contracts that 1.67.95's do not list. */
export const KEYBINDING_COMMANDS_AFTER_1_67: ReadonlySet<string> = new Set([
  "chat.citeSelection",
  "composer.sendAndNextThread",
  "terminal.next",
  "terminal.previous",
  "thread.popout",
]);

/** What a 1.67.x (or older) client decodes. */
export const KEYBINDING_COMMANDS_1_67: ReadonlySet<string> = new Set(COMMANDS_1_67_95);

/** What a 1.68.0 or 1.68.1 client knows (`STATIC_KEYBINDING_COMMANDS` at 1.68.1, 4b7d1994f22). */
export const KEYBINDING_COMMANDS_1_68: ReadonlySet<string> = new Set([
  ...COMMANDS_1_67_95,
  ...KEYBINDING_COMMANDS_AFTER_1_67,
]);

/** `script.<id>.run`, which every generation decodes (SCRIPT_RUN_COMMAND_PATTERN). */
const SCRIPT_RUN_COMMAND = /^script\.[a-z0-9][a-z0-9-]{0,23}\.run$/;

/** The commands this client can decode, or null when it takes any command. */
export function knownKeybindingCommands(client: SettingsClient): ReadonlySet<string> | null {
  if (client.openKeybindingCommands === true) return null;
  return client.httpUsageLimitSources === true
    ? KEYBINDING_COMMANDS_1_68
    : KEYBINDING_COMMANDS_1_67;
}

export function keybindingsForClient<T extends { readonly command: string }>(
  keybindings: ReadonlyArray<T>,
  client: SettingsClient,
): ReadonlyArray<T> {
  const known = knownKeybindingCommands(client);
  if (known === null) return keybindings;
  const kept = keybindings.filter(
    (binding) => known.has(binding.command) || SCRIPT_RUN_COMMAND.test(binding.command),
  );
  return kept.length === keybindings.length ? keybindings : kept;
}

/** The config stream's events with only the keybindings this client can decode. */
export function configStreamEventForClient(
  event: ServerConfigStreamEvent,
  client: SettingsClient,
): ServerConfigStreamEvent {
  if (knownKeybindingCommands(client) === null) return event;
  switch (event.type) {
    case "snapshot":
    case "compactSnapshot": {
      const keybindings = keybindingsForClient(event.config.keybindings, client);
      return keybindings === event.config.keybindings
        ? event
        : ({ ...event, config: { ...event.config, keybindings } } as ServerConfigStreamEvent);
    }
    case "keybindingsUpdated": {
      const keybindings = keybindingsForClient(event.payload.keybindings, client);
      return keybindings === event.payload.keybindings
        ? event
        : { ...event, payload: { ...event.payload, keybindings } };
    }
    default:
      return event;
  }
}
