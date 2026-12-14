/**
 * hbots hold keybindings-old-clients: a client built before 1.68.0 decodes
 * keybinding commands as a closed list and rejects the whole server config on
 * one it does not know. A 1.67.95 phone then retried getConfig forever and
 * never opened a chat. Those clients get the config without the commands
 * added since; a client that declares `httpUsageLimitSources` (added in the
 * same upstream catch-up) knows them all.
 */
import type { ServerConfigStreamEvent } from "@t3tools/contracts";

import type { SettingsClient } from "../../serverSettings.ts";

/** Keybinding commands in 1.68.0's contracts that 1.67.95's do not list. */
export const KEYBINDING_COMMANDS_AFTER_1_67: ReadonlySet<string> = new Set([
  "chat.citeSelection",
  "composer.sendAndNextThread",
  "terminal.next",
  "terminal.previous",
  "thread.popout",
]);

const knowsNewCommands = (client: SettingsClient): boolean => client.httpUsageLimitSources === true;

export function keybindingsForClient<T extends { readonly command: string }>(
  keybindings: ReadonlyArray<T>,
  client: SettingsClient,
): ReadonlyArray<T> {
  if (knowsNewCommands(client)) return keybindings;
  const kept = keybindings.filter(
    (binding) => !KEYBINDING_COMMANDS_AFTER_1_67.has(binding.command),
  );
  return kept.length === keybindings.length ? keybindings : kept;
}

/** The config stream's events with only the keybindings an old client can decode. */
export function configStreamEventForClient(
  event: ServerConfigStreamEvent,
  client: SettingsClient,
): ServerConfigStreamEvent {
  if (knowsNewCommands(client)) return event;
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
