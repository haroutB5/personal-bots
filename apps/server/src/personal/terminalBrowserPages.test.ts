// oxlint-disable effecttsgo/node-builtin-import -- reads terminal/Manager.ts to pin the hook
import * as NodeFS from "node:fs";

import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";

import {
  personalTerminalBrowserCommand,
  TERMINAL_BROWSER_PAGES_ENV,
  terminalBrowserPagesEnabled,
} from "./terminalBrowserPages.ts";

const SCRIPT = "/home/me/.t3/userdata/bin/t3-browser";

const run = (env: Record<string, string>) => {
  let writes = 0;
  const write = Effect.sync(() => {
    writes += 1;
    return SCRIPT;
  });
  return personalTerminalBrowserCommand(write).pipe(
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })),
    Effect.map((command) => ({ command, writes })),
  );
};

it("turns on only for on, 1 or true", () => {
  for (const value of ["on", "ON", " 1 ", "true"]) assert.isTrue(terminalBrowserPagesEnabled(value));
  for (const value of [undefined, "", "off", "0", "false", "yes"])
    assert.isFalse(terminalBrowserPagesEnabled(value));
});

it.effect("gives integrated terminals no BROWSER and writes no script by default", () =>
  Effect.gen(function* () {
    assert.deepEqual(yield* run({}), { command: undefined, writes: 0 });
    assert.deepEqual(yield* run({ [TERMINAL_BROWSER_PAGES_ENV]: "off" }), {
      command: undefined,
      writes: 0,
    });
  }),
);

it.effect("runs upstream's BROWSER script writer when the owner turns it on", () =>
  Effect.gen(function* () {
    assert.deepEqual(yield* run({ [TERMINAL_BROWSER_PAGES_ENV]: "on" }), {
      command: SCRIPT,
      writes: 1,
    });
  }),
);

it("keeps the hold's hook around upstream's writer in the terminal manager", () => {
  const source = NodeFS.readFileSync(new URL("../terminal/Manager.ts", import.meta.url), "utf8");
  assert.match(
    source,
    /personalTerminalBrowserCommand\(\s*writeTerminalBrowserCommand\(config\),?\s*\)/,
  );
  assert.equal(source.match(/writeTerminalBrowserCommand\(/g)?.length, 1);
});
