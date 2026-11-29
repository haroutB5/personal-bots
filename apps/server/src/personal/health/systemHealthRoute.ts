/**
 * The laptop health check over HTTP (PersonalSystemHealth.ts), for the app's
 * "Check again" and, later, the Computer tab's Stats view. The banner itself
 * needs neither route: its failing checks ride the update status answer the
 * phone already polls (updateStatusRoute.ts).
 *
 * - `GET /api/personal/system/health`: the newest report. Before the first
 *   timed round has finished it runs one, so a fresh start still answers.
 * - `POST /api/personal/system/health/check`: checks now. Checks closer than
 *   15 s apart share one report and rounds never overlap, so repeated taps
 *   cost one round of five cheap probes.
 *
 * Signed-in only, read scope. The POST takes a Bearer or DPoP token only, never
 * a cookie, so another site cannot make a browser start rounds. A round that
 * could not finish answers `report: null`, which the app shows as "not
 * checked", never as healthy.
 */
import { AuthOrchestrationReadScope } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter, HttpServerResponse } from "effect/http";

import {
  authenticatePersonalRoute,
  authenticateTokenPersonalRoute,
  personalRouteAuthResponses,
} from "../browser/routes.ts";
import { PersonalSystemHealth } from "./PersonalSystemHealth.ts";
import type { SystemHealthReport } from "./systemHealthPolicy.ts";

export const PERSONAL_SYSTEM_HEALTH_PATH = "/api/personal/system/health";
export const PERSONAL_SYSTEM_HEALTH_CHECK_PATH = "/api/personal/system/health/check";

const HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
} as const;

const answer = (report: SystemHealthReport | null) =>
  HttpServerResponse.json({ report }, { headers: HEADERS }).pipe(
    Effect.orElseSucceed(() => HttpServerResponse.text("Internal Server Error", { status: 500 })),
  );

const latestRoute = HttpRouter.add(
  "GET",
  PERSONAL_SYSTEM_HEALTH_PATH,
  Effect.gen(function* () {
    yield* authenticatePersonalRoute(AuthOrchestrationReadScope);
    const health = yield* PersonalSystemHealth;
    const latest = yield* health.latest;
    return yield* answer(latest ?? (yield* health.checkNow));
  }).pipe(Effect.catchTags(personalRouteAuthResponses)),
);

const checkRoute = HttpRouter.add(
  "POST",
  PERSONAL_SYSTEM_HEALTH_CHECK_PATH,
  Effect.gen(function* () {
    yield* authenticateTokenPersonalRoute(AuthOrchestrationReadScope);
    const health = yield* PersonalSystemHealth;
    return yield* answer(yield* health.checkNow);
  }).pipe(Effect.catchTags(personalRouteAuthResponses)),
);

export const personalSystemHealthRouteLayer = Layer.mergeAll(latestRoute, checkRoute);
