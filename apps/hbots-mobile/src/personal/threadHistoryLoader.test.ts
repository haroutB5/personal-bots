import * as Effect from "effect/Effect";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock("../authorizedRequest", () => ({ authorizedFetch: fetchMock }));

const { historyPageQuery, historyPageUrl, threadHistoryPageLoader, HISTORY_PAGE_TIMEOUT_MS } =
  await import("./threadHistoryLoader");

const THREAD = "thread-1" as never;

describe("historyPageQuery", () => {
  it("asks for compact ids and compact item bodies, and defers work, for a plain older page", () => {
    const query = historyPageQuery({ threadId: THREAD, cursor: "c1" });
    expect(Object.fromEntries(query)).toEqual({
      cursor: "c1",
      compactIds: "1",
      compactItemBodies: "1",
      deferWork: "1",
    });
  });

  it("keeps work in an anchored page and passes the view", () => {
    const query = historyPageQuery({
      threadId: THREAD,
      cursor: "c2",
      throughEntryId: "entry-9",
      view: "conversation",
    });
    expect(Object.fromEntries(query)).toEqual({
      cursor: "c2",
      compactIds: "1",
      compactItemBodies: "1",
      view: "conversation",
      throughEntryId: "entry-9",
    });
  });
});

describe("historyPageUrl", () => {
  it("targets the thread history route on the session's server", () => {
    const url = historyPageUrl({ httpBaseUrl: "https://host.example:3773" } as never, {
      threadId: "a/b" as never,
      cursor: "c",
    });
    expect(url.origin).toBe("https://host.example:3773");
    expect(url.pathname).toBe("/api/orchestration/threads/a%2Fb/history");
    expect(url.searchParams.get("compactItemBodies")).toBe("1");
  });
});

describe("threadHistoryPageLoader", () => {
  afterEach(() => {
    fetchMock.mockReset();
    vi.useRealTimers();
  });
  const STORED = { httpBaseUrl: "https://host.example" } as never;
  const load = () =>
    // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- @effect/vitest is not a dependency of this package, and the timeout case needs vitest's fake timers around a plain promise.
    Effect.runPromise(
      Effect.flip(
        threadHistoryPageLoader(STORED).load({} as never, { threadId: THREAD, cursor: "c" }),
      ),
    );
  const errorText = (error: unknown) =>
    JSON.stringify(error, (_key, value) =>
      value instanceof Error
        ? { tag: (value as { _tag?: string })._tag, message: value.message }
        : value,
    );

  it("a server error fails with the tagged error and its status", async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 503 });
    const text = errorText(await load());
    expect(text).toContain("ThreadHistoryPageLoadError");
    expect(text).toContain("Couldn't load earlier messages (503).");
  });

  it("a page that never comes back gives up after the timeout", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    fetchMock.mockImplementation(
      (_stored: unknown, _url: unknown, init: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) =>
          init.signal.addEventListener("abort", () => reject(new Error("aborted"))),
        ),
    );
    const pending = load();
    await vi.advanceTimersByTimeAsync(HISTORY_PAGE_TIMEOUT_MS + 1);
    expect(errorText(await pending)).toContain("the server took too long.");
  });

  it("a body that is not a history page fails plainly", async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ nope: true }) });
    expect(errorText(await load())).toContain("Couldn't load earlier messages.");
  });
});
