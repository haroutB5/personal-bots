import * as Option from "effect/Option";
import { ThreadSyncError } from "@t3tools/client-runtime/state/threads";
import { describe, expect, it } from "vite-plus/test";

import { threadLoadProblem } from "./threadLoadProblem";

const state = (
  overrides: Partial<Parameters<typeof threadLoadProblem>[0]> = {},
): Parameters<typeof threadLoadProblem>[0] => ({
  status: "synchronizing",
  error: Option.none(),
  data: Option.none(),
  ...overrides,
});

describe("threadLoadProblem", () => {
  it("is still loading with no error", () => {
    expect(threadLoadProblem(state())).toBeNull();
  });

  it("calls a deleted chat missing", () => {
    expect(threadLoadProblem(state({ status: "deleted" }))).toEqual({ kind: "missing" });
  });

  it("calls the server's not-found answer missing, not loading", () => {
    expect(
      threadLoadProblem(
        state({
          status: "empty",
          error: Option.some(new ThreadSyncError({ detail: "Thread qa-x was not found" })),
        }),
      ),
    ).toEqual({ kind: "missing" });
  });

  it("reports any other failure as an error to retry", () => {
    expect(threadLoadProblem(state({ error: Option.some(new ThreadSyncError()) }))).toEqual({
      kind: "error",
      message: "Could not synchronize the thread.",
    });
  });

  it("finds the not-found answer on the wrapped cause too", () => {
    expect(
      threadLoadProblem(
        state({
          status: "empty",
          error: Option.some(
            new ThreadSyncError({ cause: new Error("Thread qa-y was not found") }),
          ),
        }),
      ),
    ).toEqual({ kind: "missing" });
  });

  it("keeps a loaded chat on screen through a later error", () => {
    expect(
      threadLoadProblem(
        state({
          error: Option.some(new ThreadSyncError({ detail: "socket closed" })),
          data: Option.some({} as never),
        }),
      ),
    ).toBeNull();
  });
});
