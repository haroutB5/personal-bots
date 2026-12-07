// @effect-diagnostics nodeBuiltinImport:off - shared browser probing and detached Brave auto-launch use Node FS/child_process directly.
// @effect-diagnostics globalDate:off - polling deadline uses wall-clock time outside Effect.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";

import { SharedAttachError, sharedAttachError } from "./browserBackend.ts";
import { resolveBrowserExecutable } from "./browserExecutable.ts";
import {
  clearStaleProfileLock,
  detectProfileLock,
  type ProfileLockState,
} from "./browserShared.ts";
import {
  DESKTOP_SESSION_WAIT_MS,
  discoverGraphicalSession,
  resolveBrowserHeadless,
  waitForGraphicalSession,
  type GraphicalSession,
} from "./headlessMode.ts";

const PROBE_TIMEOUT_MS = 2_000;
const AUTO_LAUNCH_TIMEOUT_MS = 15_000;
const AUTO_LAUNCH_POLL_MS = 200;
const CHROME_PRODUCT = /^(Headless)?Chrome\//;

/**
 * Launch flags the shared Brave always gets, after the profile and port.
 *
 * `--remote-debugging-port` alone makes Brave report `navigator.webdriver = true`
 * on every page, even with no client attached, and Cloudflare, Turnstile and
 * fingerprint checks treat that as a bot (1.67.88 diagnosis:
 * brave-diag/REPORT.md). Turning the AutomationControlled blink feature off
 * clears it; the debugging port keeps working.
 */
export const SHARED_BRAVE_EXTRA_ARGS: ReadonlyArray<string> = [
  "--disable-blink-features=AutomationControlled",
];

/**
 * The command that starts the shared Brave. Under systemd (INVOCATION_ID is set) a
 * detached child still lives in the hbots unit's cgroup, and the unit's
 * KillMode=control-group would kill Harout's browser on every hbots restart. There
 * Brave runs in its own transient user scope: `systemd-run --scope` creates the
 * scope and then execs Brave, so the child pid and exit status are Brave's own.
 */
export const sharedBraveCommand = (
  executablePath: string,
  args: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv,
  unitSuffix: string,
): { readonly file: string; readonly args: ReadonlyArray<string> } => {
  if ((env.INVOCATION_ID ?? "") === "") return { file: executablePath, args };
  return {
    file: "systemd-run",
    args: [
      "--user",
      "--scope",
      "--collect",
      "--quiet",
      `--unit=hbots-shared-brave-${unitSuffix.replace(/[^A-Za-z0-9-]/g, "")}`,
      "--",
      executablePath,
      ...args,
    ],
  };
};

interface PortFile {
  readonly port: number;
  readonly browserPath: string;
}

const readPortFile = async (userDataDir: string): Promise<PortFile> => {
  const text = await NodeFSP.readFile(
    NodePath.join(userDataDir, "DevToolsActivePort"),
    "utf8",
  ).catch((cause: NodeJS.ErrnoException) => {
    throw cause.code === "ENOENT" ? sharedAttachError("brave-not-running") : cause;
  });
  const [portLine = "", pathLine = ""] = text.trim().split("\n");
  const port = Number(portLine.trim());
  const browserPath = pathLine.trim();
  if (
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65_535 ||
    !browserPath.startsWith("/devtools/")
  ) {
    throw sharedAttachError("port-file-stale");
  }
  return { port, browserPath };
};

const probeVersion = async (port: number): Promise<unknown> => {
  const response = await fetch(`http://127.0.0.1:${port}/json/version`, {
    signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
  }).catch((cause: unknown) => {
    throw cause instanceof Error && cause.name === "TimeoutError"
      ? sharedAttachError("wrong-browser")
      : sharedAttachError("port-file-stale");
  });
  if (!response.ok) throw sharedAttachError("wrong-browser");
  return response.json().catch(() => {
    throw sharedAttachError("wrong-browser");
  });
};

export const resolveSharedEndpoint = async (
  userDataDir: string,
): Promise<{ readonly wsEndpoint: string }> => {
  const { port, browserPath } = await readPortFile(userDataDir);
  const version = await probeVersion(port);
  const answer = (typeof version === "object" && version !== null ? version : {}) as {
    readonly Browser?: unknown;
    readonly webSocketDebuggerUrl?: unknown;
  };
  const advertised =
    typeof answer.webSocketDebuggerUrl === "string"
      ? URL.canParse(answer.webSocketDebuggerUrl)
        ? new URL(answer.webSocketDebuggerUrl).pathname
        : null
      : null;
  if (
    typeof answer.Browser !== "string" ||
    !CHROME_PRODUCT.test(answer.Browser) ||
    advertised !== browserPath
  ) {
    throw sharedAttachError("wrong-browser");
  }
  return { wsEndpoint: `ws://127.0.0.1:${port}${browserPath}` };
};

export interface SharedBraveChildProcess {
  once(event: "error", listener: (error: Error) => void): unknown;
  once(
    event: "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
  off?(
    event: "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
  unref(): void;
}

export interface SharedBrowserLaunchOptions {
  readonly userDataDir: string;
  readonly executablePath?: string | undefined;
  readonly headless?: boolean | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
}

export interface EnsureSharedEndpointDeps {
  readonly resolveEndpoint?: (userDataDir: string) => Promise<{ readonly wsEndpoint: string }>;
  readonly detectLock?: (profileDir: string) => Promise<ProfileLockState>;
  readonly clearStaleLock?: (profileDir: string) => Promise<boolean>;
  readonly removeStalePortFile?: (userDataDir: string) => Promise<void>;
  readonly resolveExecutable?: (configured: string | undefined, env: NodeJS.ProcessEnv) => string;
  readonly discoverSession?: (env: NodeJS.ProcessEnv) => GraphicalSession;
  /** True only for the explicit headless override; a missing session never makes it true. */
  readonly resolveHeadless?: (env: NodeJS.ProcessEnv) => boolean;
  /** How long a launch waits for the desktop session before `no-desktop-session` (ms). */
  readonly sessionWaitMs?: number;
  readonly spawn?: (
    executablePath: string,
    args: ReadonlyArray<string>,
    options: {
      readonly detached: true;
      readonly stdio: "ignore";
      readonly env: NodeJS.ProcessEnv;
    },
  ) => SharedBraveChildProcess;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
  readonly pollIntervalMs?: number;
  readonly timeoutMs?: number;
}

/**
 * Resolves the shared Brave debugging endpoint, automatically launching a
 * detached Brave instance on `userDataDir` if Brave is not running (or left a
 * stale `DevToolsActivePort` with no live process holding the profile).
 *
 * Refuses to launch when another browser answers on the port (`wrong-browser`)
 * or when a live process already holds the profile lock.
 *
 * Brave is always launched with a window. With no desktop session yet (hbots
 * starts at boot, before login) the launch waits up to `sessionWaitMs` for one
 * and then fails with `no-desktop-session`, which the next browser call retries;
 * it never falls back to headless. Only `T3CODE_PERSONAL_BROWSER_HEADLESS=1`
 * (or an explicit `headless: true`) launches headless.
 */
export const ensureSharedEndpoint = async (
  options: SharedBrowserLaunchOptions,
  deps: EnsureSharedEndpointDeps = {},
): Promise<{ readonly wsEndpoint: string }> => {
  const resolveEndpoint = deps.resolveEndpoint ?? resolveSharedEndpoint;
  const detectLock = deps.detectLock ?? detectProfileLock;
  const clearStaleLock = deps.clearStaleLock ?? clearStaleProfileLock;
  const removeStalePortFile =
    deps.removeStalePortFile ??
    ((dir: string) =>
      NodeFSP.unlink(NodePath.join(dir, "DevToolsActivePort")).catch(() => undefined));
  const resolveExecutable =
    deps.resolveExecutable ??
    ((configured: string | undefined, env: NodeJS.ProcessEnv) =>
      resolveBrowserExecutable({ configured, env }));
  const discoverSession = deps.discoverSession ?? discoverGraphicalSession;
  const resolveHeadless =
    deps.resolveHeadless ?? ((env: NodeJS.ProcessEnv) => resolveBrowserHeadless(env));
  const spawn =
    deps.spawn ??
    ((
      executablePath: string,
      args: ReadonlyArray<string>,
      spawnOptions: {
        readonly detached: true;
        readonly stdio: "ignore";
        readonly env: NodeJS.ProcessEnv;
      },
    ) => NodeChildProcess.spawn(executablePath, args, spawnOptions));
  const sleep = deps.sleep ?? ((ms: number) => NodeTimersPromises.setTimeout(ms));
  const now = deps.now ?? (() => Date.now());
  const pollIntervalMs = deps.pollIntervalMs ?? AUTO_LAUNCH_POLL_MS;
  const timeoutMs = deps.timeoutMs ?? AUTO_LAUNCH_TIMEOUT_MS;

  try {
    return await resolveEndpoint(options.userDataDir);
  } catch (cause) {
    if (!(cause instanceof SharedAttachError)) throw cause;
    if (cause.reason !== "brave-not-running" && cause.reason !== "port-file-stale") {
      throw cause;
    }
    const lock = await detectLock(options.userDataDir);
    if (lock.locked) {
      throw cause;
    }
    if (lock.stale) {
      await clearStaleLock(options.userDataDir).catch(() => false);
    }
    if (cause.reason === "port-file-stale") {
      await removeStalePortFile(options.userDataDir).catch(() => undefined);
    }
  }

  const baseEnv = options.env ?? process.env;
  const headless = options.headless ?? resolveHeadless(baseEnv);
  let session = discoverSession(baseEnv);
  if (!headless && !session.available) {
    session = await waitForGraphicalSession(baseEnv, {
      discover: discoverSession,
      sleep,
      now,
      timeoutMs: deps.sessionWaitMs ?? DESKTOP_SESSION_WAIT_MS,
    });
    if (!session.available) throw sharedAttachError("no-desktop-session");
  }
  const launchEnv: NodeJS.ProcessEnv = { ...baseEnv, ...session.env };

  let executablePath: string;
  try {
    executablePath = resolveExecutable(options.executablePath, launchEnv);
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    throw sharedAttachError("launch-failed", message);
  }

  if (deps.spawn === undefined) {
    await NodeFSP.mkdir(options.userDataDir, { recursive: true }).catch(() => undefined);
  }

  const args = [
    `--user-data-dir=${options.userDataDir}`,
    "--remote-debugging-port=0",
    "--no-first-run",
    "--no-default-browser-check",
    ...SHARED_BRAVE_EXTRA_ARGS,
    ...(headless
      ? ["--headless=new"]
      : launchEnv.WAYLAND_DISPLAY !== undefined && (launchEnv.DISPLAY ?? "") === ""
        ? ["--ozone-platform=wayland"]
        : []),
  ];

  const command = sharedBraveCommand(executablePath, args, launchEnv, `${process.pid}-${now()}`);

  const childState: {
    spawnError: Error | null;
    exited: { readonly code: number | null; readonly signal: NodeJS.Signals | null } | null;
  } = { spawnError: null, exited: null };
  let child: SharedBraveChildProcess;
  try {
    child = spawn(command.file, command.args, {
      detached: true,
      stdio: "ignore",
      env: launchEnv,
    });
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    throw sharedAttachError("launch-failed", `Failed to launch Brave: ${message}`);
  }

  const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
    childState.exited = { code, signal };
  };
  child.once("error", (err) => {
    childState.spawnError = err;
  });
  child.once("exit", onExit);
  child.unref();

  const deadline = now() + timeoutMs;
  try {
    while (true) {
      if (childState.spawnError !== null) {
        throw sharedAttachError(
          "launch-failed",
          `Failed to launch Brave: ${childState.spawnError.message}`,
        );
      }
      try {
        return await resolveEndpoint(options.userDataDir);
      } catch (cause) {
        if (!(cause instanceof SharedAttachError)) throw cause;
        if (cause.reason === "wrong-browser" || cause.reason === "launch-failed") {
          throw cause;
        }
      }
      const exitInfo = childState.exited;
      if (exitInfo !== null && (exitInfo.code !== 0 || exitInfo.signal !== null)) {
        const status =
          exitInfo.signal !== null
            ? `signal ${exitInfo.signal}`
            : `code ${exitInfo.code ?? "unknown"}`;
        throw sharedAttachError(
          "launch-failed",
          `Brave exited before its debugging port was ready (${status}).`,
        );
      }
      if (now() >= deadline) {
        throw sharedAttachError(
          "launch-failed",
          `Timed out waiting for Brave to open its debugging port after ${timeoutMs}ms.`,
        );
      }
      await sleep(pollIntervalMs);
    }
  } finally {
    child.off?.("exit", onExit);
  }
};
