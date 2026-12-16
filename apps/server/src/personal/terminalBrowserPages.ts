/**
 * hbots hold terminal-browser-pages (keep_ours, 1.68.4). Upstream 56c4cb9403f gives integrated
 * terminals on Linux a BROWSER command (`<stateDir>/bin/t3-browser`), so a page a terminal command
 * opens (`gh auth login --web`, a dev server's `--open`) becomes a tab in the thread's built-in
 * browser instead of the laptop's default browser. Harout has not decided yet, and the built-in
 * browser can be the Playwright browser the bots share, so terminals get no BROWSER from T3 until
 * he does. `T3CODE_TERMINAL_BROWSER_PAGES=on` (then the usual idle restart) turns upstream's
 * behaviour on without a release. To adopt it for good, drop the wrapper call in
 * terminal/Manager.ts and this file, and mark the decision accepted in held-upstream.json.
 */
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

export const TERMINAL_BROWSER_PAGES_ENV = "T3CODE_TERMINAL_BROWSER_PAGES";

export const terminalBrowserPagesEnabled = (value: string | undefined): boolean => {
  const normalized = value?.trim().toLowerCase();
  return normalized === "on" || normalized === "1" || normalized === "true";
};

/** Runs upstream's BROWSER-script writer only when the owner turned the feature on. */
export const personalTerminalBrowserCommand = <E, R>(
  writeBrowserCommand: Effect.Effect<string | undefined, E, R>,
): Effect.Effect<string | undefined, E, R> =>
  Config.String(TERMINAL_BROWSER_PAGES_ENV).pipe(
    Config.option,
    Effect.map(Option.getOrUndefined),
    Effect.orElseSucceed(() => undefined),
    Effect.flatMap((value) =>
      terminalBrowserPagesEnabled(value) ? writeBrowserCommand : Effect.succeed(undefined),
    ),
  );
