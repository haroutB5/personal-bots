import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { SharedAttachError, sharedAttachError, sharedAttachSentence } from "./browserBackend.ts";
import { BrowserExecutableUnavailable } from "./browserExecutable.ts";
import {
  ensureSharedEndpoint,
  resolveSharedEndpoint,
  sharedBraveCommand,
  type SharedBraveChildProcess,
} from "./sharedBrowser.ts";

const folders: string[] = [];
const servers: NodeHttp.Server[] = [];

const freshFolder = () => {
  const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hbots-shared-"));
  folders.push(folder);
  return folder;
};

afterEach(async () => {
  for (const folder of folders.splice(0)) NodeFS.rmSync(folder, { recursive: true, force: true });
  await Promise.all(
    servers.splice(0).map((server) => new Promise<void>((done) => server.close(() => done()))),
  );
});

const serve = async (reply: (url: string) => { status: number; body: string }) => {
  const server = NodeHttp.createServer((incoming, outgoing) => {
    const { status, body } = reply(incoming.url ?? "");
    outgoing.writeHead(status, { "content-type": "application/json" });
    outgoing.end(body);
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  return (server.address() as NodeNet.AddressInfo).port;
};

const unusedPort = async () => {
  const server = NodeHttp.createServer();
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const { port } = server.address() as NodeNet.AddressInfo;
  await new Promise<void>((done) => server.close(() => done()));
  return port;
};

const writePortFile = (folder: string, contents: string) =>
  NodeFS.writeFileSync(NodePath.join(folder, "DevToolsActivePort"), contents);

const reasonOf = async (folder: string) => {
  const failure = await resolveSharedEndpoint(folder).then(
    () => null,
    (cause: unknown) => cause,
  );
  expect(failure).toBeInstanceOf(SharedAttachError);
  return failure as SharedAttachError;
};

const BROWSER_PATH = "/devtools/browser/0b9d6a54-61a7-4b0f-9b3e-2d3cbb3f5d11";
const versionBody = (port: number, path = BROWSER_PATH) =>
  JSON.stringify({
    Browser: "Chrome/156.0.0.0",
    "Protocol-Version": "1.3",
    webSocketDebuggerUrl: `ws://127.0.0.1:${port}${path}`,
  });

describe("attaching to the shared browser", () => {
  it("reads the port file and returns the browser websocket on loopback", async () => {
    const folder = freshFolder();
    const port = await serve(() => ({ status: 200, body: versionBody(0) }));
    writePortFile(folder, `${port}\n${BROWSER_PATH}\n`);

    await expect(resolveSharedEndpoint(folder)).resolves.toEqual({
      wsEndpoint: `ws://127.0.0.1:${port}${BROWSER_PATH}`,
    });
  });

  it("says Brave is not open when the folder has no port file", async () => {
    const error = await reasonOf(freshFolder());

    expect(error.reason).toBe("brave-not-running");
    expect(error.message).toBe("Brave is not open on the laptop. Ask Harout to open it.");
  });

  it("says the port file is stale when nothing answers on its port", async () => {
    const folder = freshFolder();
    writePortFile(folder, `${await unusedPort()}\n${BROWSER_PATH}\n`);

    const error = await reasonOf(folder);

    expect(error.reason).toBe("port-file-stale");
    expect(error.message).toBe(sharedAttachSentence("port-file-stale"));
  });

  it("treats an unreadable port file as stale", async () => {
    const folder = freshFolder();
    writePortFile(folder, "not-a-port\n");

    expect((await reasonOf(folder)).reason).toBe("port-file-stale");
  });

  it("says it is the wrong browser when the port answers with something else", async () => {
    const folder = freshFolder();
    const port = await serve(() => ({ status: 200, body: "<html>router login</html>" }));
    writePortFile(folder, `${port}\n${BROWSER_PATH}\n`);

    const error = await reasonOf(folder);

    expect(error.reason).toBe("wrong-browser");
    expect(error.message).toBe(sharedAttachSentence("wrong-browser"));
  });

  it("says it is the wrong browser when the answer names a different browser id", async () => {
    const folder = freshFolder();
    const port = await serve(() => ({
      status: 200,
      body: versionBody(0, "/devtools/browser/another-instance"),
    }));
    writePortFile(folder, `${port}\n${BROWSER_PATH}\n`);

    expect((await reasonOf(folder)).reason).toBe("wrong-browser");
  });

  it("says it is the wrong browser when it does not call itself Chrome", async () => {
    const folder = freshFolder();
    const port = await serve(() => ({
      status: 200,
      body: JSON.stringify({
        Browser: "Firefox/140.0",
        webSocketDebuggerUrl: `ws://127.0.0.1:0${BROWSER_PATH}`,
      }),
    }));
    writePortFile(folder, `${port}\n${BROWSER_PATH}\n`);

    expect((await reasonOf(folder)).reason).toBe("wrong-browser");
  });

  it("gives each failure its own plain sentence", () => {
    expect(sharedAttachSentence("brave-not-running")).toBe(
      "Brave is not open on the laptop. Ask Harout to open it.",
    );
    expect(sharedAttachSentence("port-file-stale")).toBe(
      "Brave's debugging port file is out of date and nothing answers on it. Ask Harout to restart Brave.",
    );
    expect(sharedAttachSentence("wrong-browser")).toBe(
      "Something other than Brave answers on Brave's debugging port. Ask Harout to check the shared browser setting.",
    );
    expect(sharedAttachSentence("launch-failed")).toBe(
      "Brave could not be started automatically on the laptop. Ask Harout to open it.",
    );
    expect(sharedAttachSentence("no-desktop-session")).toBe(
      "The laptop's desktop session is not up yet, so the browser cannot open its window. Try again in a minute; if it keeps failing, Harout needs to log in on the laptop.",
    );
  });
});

interface FakeChild extends SharedBraveChildProcess {
  readonly unref: ReturnType<typeof vi.fn<() => void>>;
  emitError: (err: Error) => void;
  emitExit: (code: number | null, signal: NodeJS.Signals | null) => void;
}

const makeFakeChild = (): FakeChild => {
  const errorListeners: Array<(err: Error) => void> = [];
  const exitListeners: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = [];
  const unref = vi.fn();
  return {
    once: (event: "error" | "exit", listener: (...args: any[]) => void) => {
      if (event === "error") errorListeners.push(listener as (err: Error) => void);
      else
        exitListeners.push(
          listener as (code: number | null, signal: NodeJS.Signals | null) => void,
        );
    },
    off: (
      event: "exit",
      listener: (code: number | null, signal: NodeJS.Signals | null) => void,
    ) => {
      if (event === "exit") {
        const index = exitListeners.indexOf(listener);
        if (index !== -1) exitListeners.splice(index, 1);
      }
    },
    unref,
    emitError: (err) => {
      for (const listener of errorListeners.splice(0)) listener(err);
    },
    emitExit: (code, signal) => {
      for (const listener of exitListeners.splice(0)) listener(code, signal);
    },
  };
};

describe("ensureSharedEndpoint auto-launch", () => {
  const ENDPOINT = { wsEndpoint: `ws://127.0.0.1:9222${BROWSER_PATH}` };
  const UNLOCKED = { locked: false, pid: null, stale: false } as const;
  const STALE_LOCK = { locked: false, pid: 99999, stale: true } as const;
  const LIVE_LOCK = { locked: true, pid: 12345, stale: false } as const;

  it("returns immediately without spawning when Brave is already running", async () => {
    const spawn = vi.fn();
    const resolveEndpoint = vi.fn(async () => ENDPOINT);

    const result = await ensureSharedEndpoint(
      { userDataDir: "/fake/brave" },
      { resolveEndpoint, spawn },
    );

    expect(result).toEqual(ENDPOINT);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("auto-launches Brave detached on missing port file and polls until ready", async () => {
    const child = makeFakeChild();
    const spawn = vi.fn(() => child);
    let attempts = 0;
    const resolveEndpoint = vi.fn(async () => {
      attempts++;
      if (attempts < 3) throw sharedAttachError("brave-not-running");
      return ENDPOINT;
    });
    const sleep = vi.fn(async () => undefined);

    const result = await ensureSharedEndpoint(
      { userDataDir: "/fake/brave", env: {} },
      {
        resolveEndpoint,
        detectLock: vi.fn(async () => UNLOCKED),
        resolveExecutable: vi.fn(() => "/usr/bin/brave"),
        discoverSession: vi.fn(() => ({
          available: true,
          env: {
            WAYLAND_DISPLAY: "wayland-1",
            DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
          },
          detail: "wayland wayland-1",
        })),
        resolveHeadless: vi.fn(() => false),
        spawn,
        sleep,
        pollIntervalMs: 10,
        timeoutMs: 1_000,
      },
    );

    expect(result).toEqual(ENDPOINT);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn).toHaveBeenCalledWith(
      "/usr/bin/brave",
      [
        "--user-data-dir=/fake/brave",
        "--remote-debugging-port=0",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-blink-features=AutomationControlled",
        "--ozone-platform=wayland",
      ],
      {
        detached: true,
        stdio: "ignore",
        env: {
          WAYLAND_DISPLAY: "wayland-1",
          DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
        },
      },
    );
    expect(child.unref).toHaveBeenCalledTimes(1);
    expect(resolveEndpoint).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it("never falls back to --headless=new: waits for the desktop session, then launches headed", async () => {
    const child = makeFakeChild();
    const spawn = vi.fn(() => child);
    let attempts = 0;
    const resolveEndpoint = vi.fn(async () => {
      attempts++;
      if (attempts === 1) throw sharedAttachError("brave-not-running");
      return ENDPOINT;
    });
    let clock = 1_000;
    const discoverSession = vi.fn(() =>
      clock < 4_000
        ? { available: false, env: {}, detail: "no graphical session found" }
        : {
            available: true,
            env: { WAYLAND_DISPLAY: "wayland-1" },
            detail: "wayland wayland-1",
          },
    );

    await ensureSharedEndpoint(
      { userDataDir: "/fake/brave", env: {} },
      {
        resolveEndpoint,
        detectLock: vi.fn(async () => UNLOCKED),
        resolveExecutable: vi.fn(() => "/usr/bin/brave"),
        discoverSession,
        spawn,
        sleep: vi.fn(async (ms: number) => {
          clock += ms;
        }),
        now: () => clock,
      },
    );

    expect(spawn).toHaveBeenCalledTimes(1);
    const args = (spawn.mock.calls[0] as unknown as [string, ReadonlyArray<string>])[1];
    expect(args).not.toContain("--headless=new");
    expect(args).toContain("--ozone-platform=wayland");
    expect(args).toContain("--disable-blink-features=AutomationControlled");
    expect(discoverSession.mock.calls.length).toBeGreaterThan(1);
  });

  it("with no desktop session at all, fails retryably with no-desktop-session and never spawns headless", async () => {
    const spawn = vi.fn();
    let clock = 1_000;
    const sleep = vi.fn(async (ms: number) => {
      clock += ms;
    });

    const failure = await ensureSharedEndpoint(
      { userDataDir: "/fake/brave", env: {} },
      {
        resolveEndpoint: vi.fn(async () => {
          throw sharedAttachError("brave-not-running");
        }),
        detectLock: vi.fn(async () => UNLOCKED),
        resolveExecutable: vi.fn(() => "/usr/bin/brave"),
        discoverSession: vi.fn(() => ({
          available: false,
          env: {},
          detail: "no graphical session found",
        })),
        spawn,
        sleep,
        now: () => clock,
        sessionWaitMs: 5_000,
      },
    ).catch((cause: unknown) => cause);

    expect(failure).toBeInstanceOf(SharedAttachError);
    expect((failure as SharedAttachError).reason).toBe("no-desktop-session");
    expect((failure as SharedAttachError).message).toBe(sharedAttachSentence("no-desktop-session"));
    expect((failure as SharedAttachError).message).toContain("Try again");
    expect(spawn).not.toHaveBeenCalled();
    // Bounded: the wait stopped at its deadline.
    expect(clock).toBe(6_000);
  });

  it("the default (no override) environment never produces --headless=new on a host with no display", async () => {
    const spawn = vi.fn();
    let clock = 0;
    const failure = await ensureSharedEndpoint(
      // A boot-started service: no DISPLAY, no WAYLAND_DISPLAY, an empty runtime dir.
      { userDataDir: "/fake/brave", env: { XDG_RUNTIME_DIR: "/nonexistent-hbots-runtime" } },
      {
        resolveEndpoint: vi.fn(async () => {
          throw sharedAttachError("brave-not-running");
        }),
        detectLock: vi.fn(async () => UNLOCKED),
        resolveExecutable: vi.fn(() => "/usr/bin/brave"),
        spawn,
        sleep: vi.fn(async (ms: number) => {
          clock += ms;
        }),
        now: () => clock,
      },
    ).catch((cause: unknown) => cause);

    expect((failure as SharedAttachError).reason).toBe("no-desktop-session");
    expect(spawn).not.toHaveBeenCalled();
  });

  it("keeps the explicit operator override: T3CODE_PERSONAL_BROWSER_HEADLESS=1 launches headless without waiting", async () => {
    const child = makeFakeChild();
    const spawn = vi.fn(() => child);
    let attempts = 0;
    const discoverSession = vi.fn(() => ({ available: false, env: {}, detail: "none" }));
    const sleep = vi.fn(async () => undefined);

    await ensureSharedEndpoint(
      { userDataDir: "/fake/brave", env: { T3CODE_PERSONAL_BROWSER_HEADLESS: "1" } },
      {
        resolveEndpoint: vi.fn(async () => {
          attempts++;
          if (attempts === 1) throw sharedAttachError("brave-not-running");
          return ENDPOINT;
        }),
        detectLock: vi.fn(async () => UNLOCKED),
        resolveExecutable: vi.fn(() => "/usr/bin/brave"),
        discoverSession,
        spawn,
        sleep,
      },
    );

    expect(spawn).toHaveBeenCalledWith(
      "/usr/bin/brave",
      [
        "--user-data-dir=/fake/brave",
        "--remote-debugging-port=0",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-blink-features=AutomationControlled",
        "--headless=new",
      ],
      expect.objectContaining({ detached: true, stdio: "ignore" }),
    );
    expect(discoverSession).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("under systemd, launches Brave in its own user scope so an hbots restart cannot kill it", async () => {
    const child = makeFakeChild();
    const spawn = vi.fn(() => child);
    let attempts = 0;
    const resolveEndpoint = vi.fn(async () => {
      attempts++;
      if (attempts === 1) throw sharedAttachError("brave-not-running");
      return ENDPOINT;
    });

    await ensureSharedEndpoint(
      { userDataDir: "/fake/brave", env: { INVOCATION_ID: "abc123" } },
      {
        resolveEndpoint,
        detectLock: vi.fn(async () => UNLOCKED),
        resolveExecutable: vi.fn(() => "/usr/bin/brave"),
        discoverSession: vi.fn(() => ({
          available: true,
          env: { WAYLAND_DISPLAY: "wayland-1" },
          detail: "wayland wayland-1",
        })),
        resolveHeadless: vi.fn(() => false),
        spawn,
        sleep: vi.fn(async () => undefined),
        now: () => 1_700_000_000_000,
      },
    );

    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn).toHaveBeenCalledWith(
      "systemd-run",
      [
        "--user",
        "--scope",
        "--collect",
        "--quiet",
        `--unit=hbots-shared-brave-${process.pid}-1700000000000`,
        "--",
        "/usr/bin/brave",
        "--user-data-dir=/fake/brave",
        "--remote-debugging-port=0",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-blink-features=AutomationControlled",
        "--ozone-platform=wayland",
      ],
      expect.objectContaining({ detached: true, stdio: "ignore" }),
    );
    expect(child.unref).toHaveBeenCalledTimes(1);
  });

  it("sharedBraveCommand runs Brave directly outside systemd and keeps the unit name safe", () => {
    expect(sharedBraveCommand("/usr/bin/brave", ["--a"], {}, "1-2")).toEqual({
      file: "/usr/bin/brave",
      args: ["--a"],
    });
    expect(sharedBraveCommand("/usr/bin/brave", ["--a"], { INVOCATION_ID: "" }, "1-2").file).toBe(
      "/usr/bin/brave",
    );
    const scoped = sharedBraveCommand(
      "/usr/bin/brave",
      ["--a"],
      { INVOCATION_ID: "x" },
      "1;rm -rf/ 2",
    );
    expect(scoped.file).toBe("systemd-run");
    expect(scoped.args).toContain("--unit=hbots-shared-brave-1rm-rf2");
    expect(scoped.args.slice(-3)).toEqual(["--", "/usr/bin/brave", "--a"]);
  });

  it("clears stale lock and stale port file before auto-launching when no live Brave holds the profile", async () => {
    const child = makeFakeChild();
    const spawn = vi.fn(() => child);
    const clearStaleLock = vi.fn(async () => true);
    const removeStalePortFile = vi.fn(async () => undefined);
    let attempts = 0;
    const resolveEndpoint = vi.fn(async () => {
      attempts++;
      if (attempts === 1) throw sharedAttachError("port-file-stale");
      return ENDPOINT;
    });

    const result = await ensureSharedEndpoint(
      { userDataDir: "/fake/brave", env: { DISPLAY: ":0" } },
      {
        resolveEndpoint,
        detectLock: vi.fn(async () => STALE_LOCK),
        clearStaleLock,
        removeStalePortFile,
        resolveExecutable: vi.fn(() => "/usr/bin/brave"),
        discoverSession: vi.fn(() => ({
          available: true,
          env: { DISPLAY: ":0" },
          detail: "X :0",
        })),
        resolveHeadless: vi.fn(() => false),
        spawn,
        sleep: vi.fn(async () => undefined),
      },
    );

    expect(result).toEqual(ENDPOINT);
    expect(clearStaleLock).toHaveBeenCalledWith("/fake/brave");
    expect(removeStalePortFile).toHaveBeenCalledWith("/fake/brave");
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(child.unref).toHaveBeenCalledTimes(1);
  });

  it("does not auto-launch on stale port file when a live Brave still holds the profile lock", async () => {
    const spawn = vi.fn();
    const removeStalePortFile = vi.fn(async () => undefined);

    const failure = await ensureSharedEndpoint(
      { userDataDir: "/fake/brave" },
      {
        resolveEndpoint: vi.fn(async () => {
          throw sharedAttachError("port-file-stale");
        }),
        detectLock: vi.fn(async () => LIVE_LOCK),
        removeStalePortFile,
        spawn,
      },
    ).catch((cause: unknown) => cause);

    expect(failure).toBeInstanceOf(SharedAttachError);
    expect((failure as SharedAttachError).reason).toBe("port-file-stale");
    expect(spawn).not.toHaveBeenCalled();
    expect(removeStalePortFile).not.toHaveBeenCalled();
  });

  it("refuses to auto-launch on wrong-browser", async () => {
    const spawn = vi.fn();
    const detectLock = vi.fn(async () => UNLOCKED);

    const failure = await ensureSharedEndpoint(
      { userDataDir: "/fake/brave" },
      {
        resolveEndpoint: vi.fn(async () => {
          throw sharedAttachError("wrong-browser");
        }),
        detectLock,
        spawn,
      },
    ).catch((cause: unknown) => cause);

    expect(failure).toBeInstanceOf(SharedAttachError);
    expect((failure as SharedAttachError).reason).toBe("wrong-browser");
    expect(spawn).not.toHaveBeenCalled();
    expect(detectLock).not.toHaveBeenCalled();
  });

  it("fails with launch-failed on polling timeout", async () => {
    const child = makeFakeChild();
    let clock = 1_000;

    const failure = await ensureSharedEndpoint(
      { userDataDir: "/fake/brave", env: {} },
      {
        resolveEndpoint: vi.fn(async () => {
          throw sharedAttachError("brave-not-running");
        }),
        detectLock: vi.fn(async () => UNLOCKED),
        resolveExecutable: vi.fn(() => "/usr/bin/brave"),
        discoverSession: vi.fn(() => ({ available: false, env: {}, detail: "none" })),
        resolveHeadless: vi.fn(() => true),
        spawn: vi.fn(() => child),
        sleep: vi.fn(async (ms: number) => {
          clock += ms;
        }),
        now: () => clock,
        pollIntervalMs: 100,
        timeoutMs: 300,
      },
    ).catch((cause: unknown) => cause);

    expect(failure).toBeInstanceOf(SharedAttachError);
    expect((failure as SharedAttachError).reason).toBe("launch-failed");
    expect((failure as SharedAttachError).message).toContain("Timed out waiting for Brave");
  });

  it("fails fast with launch-failed when spawned Brave exits non-zero", async () => {
    const child = makeFakeChild();
    const sleep = vi.fn(async () => undefined);

    const failure = await ensureSharedEndpoint(
      { userDataDir: "/fake/brave", env: {} },
      {
        resolveEndpoint: vi.fn(async () => {
          throw sharedAttachError("brave-not-running");
        }),
        detectLock: vi.fn(async () => UNLOCKED),
        resolveExecutable: vi.fn(() => "/usr/bin/brave"),
        discoverSession: vi.fn(() => ({ available: false, env: {}, detail: "none" })),
        resolveHeadless: vi.fn(() => true),
        spawn: vi.fn(() => {
          queueMicrotask(() => child.emitExit(1, null));
          return child;
        }),
        sleep,
      },
    ).catch((cause: unknown) => cause);

    expect(failure).toBeInstanceOf(SharedAttachError);
    expect((failure as SharedAttachError).reason).toBe("launch-failed");
    expect((failure as SharedAttachError).message).toContain("code 1");
    expect(sleep).not.toHaveBeenCalled();
  });

  it("fails with launch-failed when Brave executable cannot be resolved (never falls back to Chrome)", async () => {
    const spawn = vi.fn();

    const failure = await ensureSharedEndpoint(
      { userDataDir: "/fake/brave", env: {} },
      {
        resolveEndpoint: vi.fn(async () => {
          throw sharedAttachError("brave-not-running");
        }),
        detectLock: vi.fn(async () => UNLOCKED),
        resolveExecutable: vi.fn(() => {
          throw new BrowserExecutableUnavailable("Brave browser not found.", ["/usr/bin/brave"]);
        }),
        discoverSession: vi.fn(() => ({ available: false, env: {}, detail: "none" })),
        resolveHeadless: vi.fn(() => true),
        spawn,
      },
    ).catch((cause: unknown) => cause);

    expect(failure).toBeInstanceOf(SharedAttachError);
    expect((failure as SharedAttachError).reason).toBe("launch-failed");
    expect((failure as SharedAttachError).message).toBe("Brave browser not found.");
    expect(spawn).not.toHaveBeenCalled();
  });

  it("fails with launch-failed when spawn emits an error event", async () => {
    const child = makeFakeChild();

    const failure = await ensureSharedEndpoint(
      { userDataDir: "/fake/brave", env: {} },
      {
        resolveEndpoint: vi.fn(async () => {
          throw sharedAttachError("brave-not-running");
        }),
        detectLock: vi.fn(async () => UNLOCKED),
        resolveExecutable: vi.fn(() => "/usr/bin/brave"),
        discoverSession: vi.fn(() => ({ available: false, env: {}, detail: "none" })),
        resolveHeadless: vi.fn(() => true),
        spawn: vi.fn(() => {
          queueMicrotask(() => child.emitError(new Error("spawn ENOENT")));
          return child;
        }),
        sleep: vi.fn(async () => undefined),
      },
    ).catch((cause: unknown) => cause);

    expect(failure).toBeInstanceOf(SharedAttachError);
    expect((failure as SharedAttachError).reason).toBe("launch-failed");
    expect((failure as SharedAttachError).message).toContain("spawn ENOENT");
  });
});
