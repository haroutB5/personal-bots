/**
 * hbots: phones must survive keybinding commands newer than their build.
 *
 * 1.67.95 decoded keybindings with a ForwardCompatibleArray whose recovery
 * was lost in the RPC Exit wire codec, so one unknown command failed the
 * whole getConfig response and chats stayed on "Loading chat" (1.68.0).
 * Upstream #40490 fixed the wrapper. A client built from these contracts
 * declares `openKeybindingCommands`, and the server then sends it every
 * command, so this must keep holding through the RPC path, not only in a
 * plain decode.
 */
import { assert, it } from "@effect/vitest";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { OPEN_KEYBINDING_COMMANDS_CAPABILITY } from "./environment.ts";
import { ServerConfigKeybindingsUpdatedPayload } from "./server.ts";

const shortcut = {
  key: "]",
  metaKey: false,
  ctrlKey: true,
  shiftKey: false,
  altKey: false,
  modKey: false,
};

const wireRules = [
  { command: "terminal.toggle", shortcut },
  // Unknown to these contracts (thread.recent.next was, until upstream added it in 1.68.4).
  { command: "thread.someFutureCommand", shortcut },
  { command: "someFuture.command", shortcut, whenAst: { type: "identifier", name: "x" } },
  { command: "script.build.run", shortcut },
];

it("an RPC response with unknown keybinding commands still decodes, without them", () => {
  const exitCodec = Schema.toCodecJson(
    Schema.Exit(ServerConfigKeybindingsUpdatedPayload, Schema.String, Schema.Defect()),
  );
  const decoded = Schema.decodeUnknownSync(exitCodec as never)({
    _tag: "Success",
    value: { keybindings: wireRules, issues: [] },
  }) as Exit.Exit<ServerConfigKeybindingsUpdatedPayload, string>;
  assert.isTrue(Exit.isSuccess(decoded));
  if (!Exit.isSuccess(decoded)) return;
  assert.deepEqual(
    decoded.value.keybindings.map((rule) => rule.command),
    ["terminal.toggle", "script.build.run"],
  );
});

it("the capability name is the one the server reads", () => {
  assert.equal(OPEN_KEYBINDING_COMMANDS_CAPABILITY, "openKeybindingCommands");
});
