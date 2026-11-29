// @effect-diagnostics globalConsole:off
/**
 * `GET /api/personal/performance/stream`: the Performance tab's live feed.
 *
 * Server-sent events behind the same signed-in check as the other personal
 * routes, never unauthenticated. One connection is one viewer: the sampler
 * starts on the first subscriber and stops about ten seconds after the last
 * one disconnects, and `hello` carries the ring buffer so a reload keeps its
 * charts. Nothing here samples anything by itself.
 */
import { AuthOrchestrationReadScope, type PerformanceStatics } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import { listBotProviderProcesses } from "../../provider/botProviderProcesses.ts";
import { ServerConfig } from "../../config.ts";
import { SessionStore } from "../../auth/SessionStore.ts";
import { authenticatePersonalRoute, personalRouteAuthResponses } from "../browser/routes.ts";
import { endStreamWhenSessionRevoked } from "../auth/sessionRevocationClose.ts";
import {
  PersonalBotRepository,
  type PersonalBotProviderSession,
} from "../PersonalBotRepository.ts";
import { readLiveHbotsVersion } from "../releaseVersion.ts";
import { attributeBotProcesses } from "./botAttribution.ts";
import type { BotOwner } from "./processGroups.ts";
import type { PerformanceSampler } from "./performanceSampler.ts";
import { buildPerformanceSampler, processStartedAt, type BuildSamplerDeps } from "./runtime.ts";
import type { PerformanceStreamEvent } from "@t3tools/contracts";

export const PERSONAL_PERFORMANCE_STREAM_PATH = "/api/personal/performance/stream";

/**
 * `?history=N` asks for only the newest N samples in `hello` (the phone draws
 * 90). The whole ring (15 minutes) is several times that on a slow link, and
 * the phone waits for `hello` before it shows anything. Without it, or with a
 * value that is not a whole number, `hello` carries the whole ring as before.
 */
export const PERFORMANCE_HELLO_HISTORY_PARAM = "history";

export function helloHistoryLimit(url: string): number | null {
  const query = url.indexOf("?");
  if (query === -1) return null;
  const raw = new URLSearchParams(url.slice(query + 1)).get(PERFORMANCE_HELLO_HISTORY_PARAM);
  if (raw === null || !/^\d{1,6}$/.test(raw)) return null;
  return Number(raw);
}

export function trimHello(
  event: PerformanceStreamEvent,
  limit: number | null,
): PerformanceStreamEvent {
  if (event.kind !== "hello" || limit === null || event.history.length <= limit) return event;
  return { ...event, history: limit === 0 ? [] : event.history.slice(-limit) };
}

export interface PerformanceRouteOptions {
  /** Test seam: build the sampler with fake machine deps. */
  readonly buildSampler?: (deps: BuildSamplerDeps) => PerformanceSampler;
}

/**
 * The route factory. The sampler is a per-process singleton, built on the
 * first request: it outlives every connection, which is what keeps the
 * history across reloads.
 */
export const makePersonalPerformanceStreamRouteLayer = (options: PerformanceRouteOptions = {}) => {
  const build = options.buildSampler ?? buildPerformanceSampler;
  let sampler: PerformanceSampler | null = null;

  return HttpRouter.add(
    "GET",
    PERSONAL_PERFORMANCE_STREAM_PATH,
    Effect.gen(function* () {
      // Authenticate before anything else so an anonymous probe learns nothing.
      const session = yield* authenticatePersonalRoute(AuthOrchestrationReadScope);
      const request = yield* HttpServerRequest.HttpServerRequest;
      const historyLimit = helloHistoryLimit(request.url);
      const sessions = yield* SessionStore;
      const config = yield* Effect.serviceOption(ServerConfig);
      const baseDir = config._tag === "Some" ? config.value.baseDir : undefined;
      const staticDir = config._tag === "Some" ? config.value.staticDir : undefined;
      const repository = yield* PersonalBotRepository;
      const context = yield* Effect.context<PersonalBotRepository>();

      if (sampler === null) {
        const version = yield* readLiveHbotsVersion(staticDir);
        const startedAtMs = processStartedAt();
        const statics = (): PerformanceStatics => ({
          pcModel: null,
          pcCpu: null,
          pcCores: null,
          pcThreads: null,
          pcGpu: null,
          ramGB: null,
          pcBootAt: null,
          hbotsVersion: version,
          hbotsStartedAt: startedAtMs,
        });
        // pid -> bot: the chats whose session a CLI names, plus the PIDs the
        // provider spawn sites recorded for the ones that name nothing.
        const attribute = (
          children: Parameters<NonNullable<BuildSamplerDeps["attribute"]>>[0],
        ): Promise<ReadonlyMap<number, BotOwner>> => {
          if (children.length === 0) return Promise.resolve(new Map());
          const query = repository
            .listBotProviderSessions()
            .pipe(Effect.orElseSucceed((): ReadonlyArray<PersonalBotProviderSession> => []));
          return Effect.runPromiseWith(context)(query).then((sessions) =>
            attributeBotProcesses({
              children,
              sessions,
              providerProcesses: listBotProviderProcesses(),
            }),
          );
        };
        sampler = build({
          baseDir: baseDir ?? ".",
          log: (line) => {
            console.log(`[performance] ${line}`);
          },
          startedAtMs,
          attribute,
          readStatics: statics,
        });
      }
      const active = sampler;
      if (active === null) {
        return HttpServerResponse.text("Unavailable", { status: 503 });
      }

      const queue = yield* Queue.unbounded<PerformanceStreamEvent>();
      const subscription = active.subscribe((event) => {
        Queue.offerUnsafe(queue, event);
      });
      Queue.offerUnsafe(queue, trimHello(subscription.hello, historyLimit));

      const encoder = new TextEncoder();
      const events = Stream.fromQueue(queue).pipe(
        Stream.map((event) => encoder.encode(`data: ${JSON.stringify(event)}\n\n`)),
        Stream.ensuring(Effect.sync(() => subscription.unsubscribe())),
      );
      const body = yield* endStreamWhenSessionRevoked({
        stream: events,
        until: sessions.awaitInvalidation(session.sessionId, session.proofKeyThumbprint),
      });
      return HttpServerResponse.stream(body, {
        headers: {
          "content-type": "text/event-stream",
          "cache-control": "no-store",
          connection: "keep-alive",
        },
      });
    }).pipe(Effect.catchTags(personalRouteAuthResponses)),
  );
};

export const personalPerformanceStreamRouteLayer = makePersonalPerformanceStreamRouteLayer();
