// @effect-diagnostics nodeBuiltinImport:off - the fixture needs a real directory for the config.
import * as NodeOS from "node:os";

import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthOrchestrationReadScope,
  AuthSessionId,
  type PerformanceStreamEvent,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter } from "effect/http";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { EnvironmentAuth } from "../../auth/EnvironmentAuth.ts";
import { SessionStore } from "../../auth/SessionStore.ts";
import * as ServerConfig from "../../config.ts";
import { PersonalBotRepository } from "../PersonalBotRepository.ts";
import type { PerformanceSampler } from "./performanceSampler.ts";
import {
  PERSONAL_PERFORMANCE_STREAM_PATH,
  helloHistoryLimit,
  makePersonalPerformanceStreamRouteLayer,
  trimHello,
} from "./routes.ts";

const disposers: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose();
});

const fixture = (
  watch: Effect.Effect<void, unknown> | undefined = undefined,
  hello: PerformanceStreamEvent = { kind: "hello" } as unknown as PerformanceStreamEvent,
) => {
  let revoke: () => void = () => undefined;
  const revoked = new Promise<void>((resolve) => {
    revoke = resolve;
  });
  const counts = { subscribed: 0, unsubscribed: 0 };
  const sampler = {
    subscribe: () => {
      counts.subscribed += 1;
      return {
        hello,
        onEvent: () => undefined,
        unsubscribe: () => {
          counts.unsubscribed += 1;
        },
      };
    },
  } as unknown as PerformanceSampler;
  const { handler, dispose } = HttpRouter.toWebHandler(
    makePersonalPerformanceStreamRouteLayer({ buildSampler: () => sampler }).pipe(
      Layer.provideMerge(
        Layer.succeed(ServerConfig.ServerConfig, {
          baseDir: NodeOS.tmpdir(),
        } as unknown as ServerConfig.ServerConfig["Service"]),
      ),
      Layer.provideMerge(
        Layer.succeed(PersonalBotRepository, {} as PersonalBotRepository["Service"]),
      ),
      Layer.provideMerge(
        Layer.succeed(SessionStore, {
          awaitInvalidation: () => watch ?? Effect.promise(() => revoked),
        } as unknown as SessionStore["Service"]),
      ),
      Layer.provideMerge(
        Layer.succeed(EnvironmentAuth, {
          authenticateWebSocketUpgrade: () =>
            Effect.succeed({
              sessionId: AuthSessionId.make("session-1"),
              subject: "test",
              method: "browser-session-cookie",
              scopes: [AuthOrchestrationReadScope],
            }),
        } as unknown as EnvironmentAuth["Service"]),
      ),
      Layer.provideMerge(Layer.mergeAll(NodeHttpPlatform.layer, NodeServices.layer)),
    ),
    { disableLogger: true },
  );
  disposers.push(dispose);
  return { handler, revoke, counts };
};

const pending = Symbol("pending");

describe("the performance stream", () => {
  it("ends the stream and releases the viewer slot when its session is revoked", async () => {
    const { handler, revoke, counts } = fixture();
    const response = await handler(
      new Request(`http://t3.test${PERSONAL_PERFORMANCE_STREAM_PATH}`, { method: "GET" }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();

    const hello = await reader.read();
    expect(decoder.decode(hello.value)).toBe('data: {"kind":"hello"}\n\n');

    const whileLive = await Promise.race([
      reader.read(),
      new Promise<typeof pending>((resolve) => setTimeout(() => resolve(pending), 100)),
    ]);
    expect(whileLive).toBe(pending);
    expect(counts).toEqual({ subscribed: 1, unsubscribed: 0 });

    revoke();
    const ended = await Promise.race([
      reader.read(),
      new Promise<typeof pending>((resolve) => setTimeout(() => resolve(pending), 2000)),
    ]);
    expect(ended).toEqual({ done: true, value: undefined });
    expect(counts).toEqual({ subscribed: 1, unsubscribed: 1 });
  });

  it("fails the stream, never ending it as a revoke, when the session check fails", async () => {
    const { handler, counts } = fixture(Effect.fail(new Error("database is unreadable")));
    const response = await handler(
      new Request(`http://t3.test${PERSONAL_PERFORMANCE_STREAM_PATH}`, { method: "GET" }),
    );
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const outcome = await reader.read().then(
      async (first) => {
        if (first.done) return "ended" as const;
        const next = await reader.read().then(
          (second) => (second.done ? ("ended" as const) : ("frame" as const)),
          () => "errored" as const,
        );
        return next;
      },
      () => "errored" as const,
    );
    expect(outcome).toBe("errored");
    expect(counts.unsubscribed).toBe(1);
  });
});

describe("the hello's history", () => {
  const ring = Array.from({ length: 450 }, (_, index) => ({ t: index, cpuPct: index % 100 }));
  const hello = {
    kind: "hello",
    statics: {},
    slow: null,
    history: ring,
  } as unknown as PerformanceStreamEvent;
  const historyOf = (event: PerformanceStreamEvent) =>
    event.kind === "hello" ? event.history.map((sample) => sample.t) : null;

  it("reads ?history=N, and nothing else, as the number of samples asked for", () => {
    expect(helloHistoryLimit(PERSONAL_PERFORMANCE_STREAM_PATH)).toBeNull();
    expect(helloHistoryLimit(`${PERSONAL_PERFORMANCE_STREAM_PATH}?history=90`)).toBe(90);
    expect(helloHistoryLimit(`${PERSONAL_PERFORMANCE_STREAM_PATH}?x=1&history=0`)).toBe(0);
    for (const bad of ["-1", "abc", "1e3", "", "9999999", "2.5"]) {
      expect(helloHistoryLimit(`${PERSONAL_PERFORMANCE_STREAM_PATH}?history=${bad}`)).toBeNull();
    }
  });

  it("keeps the newest samples, and the whole ring when nothing (or more) is asked", () => {
    expect(historyOf(trimHello(hello, 90))).toEqual(ring.slice(-90).map((sample) => sample.t));
    expect(historyOf(trimHello(hello, 0))).toEqual([]);
    expect(trimHello(hello, null)).toBe(hello);
    expect(trimHello(hello, 1_000)).toBe(hello);
    const sample = { kind: "sample", sample: ring[0] } as unknown as PerformanceStreamEvent;
    expect(trimHello(sample, 1)).toBe(sample);
  });

  it("sends a hello with only the asked-for history on the stream", async () => {
    const { handler, revoke } = fixture(undefined, hello);
    const read = async (path: string) => {
      const response = await handler(new Request(`http://t3.test${path}`, { method: "GET" }));
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let text = "";
      while (!text.endsWith("\n\n")) {
        const chunk = await reader.read();
        if (chunk.done) break;
        text += decoder.decode(chunk.value, { stream: true });
      }
      await reader.cancel();
      return JSON.parse(text.slice("data: ".length)) as { history: Array<{ t: number }> };
    };
    const trimmed = await read(`${PERSONAL_PERFORMANCE_STREAM_PATH}?history=90`);
    expect(trimmed.history.map((sample) => sample.t)).toEqual(
      ring.slice(-90).map((sample) => sample.t),
    );
    const whole = await read(PERSONAL_PERFORMANCE_STREAM_PATH);
    expect(whole.history).toHaveLength(450);
    revoke();
  });
});
