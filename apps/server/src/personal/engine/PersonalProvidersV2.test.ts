// oxlint-disable t3code/no-mock-soup-in-tests -- hbots suite from 1.67.x; the provider registries have no Story harness yet.
import { ProviderInstanceId, TextGenerationError } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import { PersonalProviders } from "./PersonalProviders.ts";
import { PersonalProvidersV2Live } from "./PersonalProvidersV2Live.ts";

const instanceId = ProviderInstanceId.make("claudeAgent");
const outputSchema = Schema.Struct({ verdict: Schema.String });

const instanceWith = (
  generateStructured: (input: unknown) => Effect.Effect<unknown, TextGenerationError>,
) =>
  ({
    instanceId,
    textGeneration: { generateStructured },
  }) as never;

const withProviders = <A, E>(
  getInstance: ProviderInstanceRegistry.ProviderInstanceRegistry["Service"]["getInstance"],
  body: (providers: PersonalProviders["Service"]) => Effect.Effect<A, E>,
) => {
  const registry = Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({ getInstance });
  const providerRegistry = Layer.mock(ProviderRegistry.ProviderRegistry)({});
  return Effect.gen(function* () {
    const providers = yield* PersonalProviders;
    return yield* body(providers);
  }).pipe(
    Effect.provide(
      PersonalProvidersV2Live.pipe(Layer.provide(Layer.merge(registry, providerRegistry))),
    ),
  );
};

describe("PersonalProvidersV2 structured generation", () => {
  it.effect("returns the instance's generator and answers through it", () => {
    const asked: Array<unknown> = [];
    return withProviders(
      () =>
        Effect.succeed(
          instanceWith((input) => {
            asked.push(input);
            return Effect.succeed({ verdict: "keep" });
          }),
        ),
      (providers) =>
        Effect.gen(function* () {
          const generator = yield* providers.structuredGenerator(instanceId);
          expect(Option.isSome(generator)).toBe(true);
          const answer = yield* Option.getOrThrow(generator)({
            prompt: "decide this entry",
            outputSchema,
            modelSelection: { instanceId, model: "claude-sonnet-5-5" },
          });
          expect(answer).toEqual({ verdict: "keep" });
          expect(asked).toHaveLength(1);
        }),
    );
  });

  it.effect("returns none when the instance is missing", () =>
    withProviders(
      () => Effect.succeed(undefined),
      (providers) =>
        Effect.gen(function* () {
          const generator = yield* providers.structuredGenerator(instanceId);
          expect(Option.isNone(generator)).toBe(true);
        }),
    ),
  );

  it.effect("returns none when the instance has no structured generator", () =>
    withProviders(
      () => Effect.succeed({ instanceId, textGeneration: {} } as never),
      (providers) =>
        Effect.gen(function* () {
          const generator = yield* providers.structuredGenerator(instanceId);
          expect(Option.isNone(generator)).toBe(true);
        }),
    ),
  );
});

const withRegistries = <A, E>(
  instance: unknown,
  providerList: ReadonlyArray<unknown>,
  body: (
    providers: PersonalProviders["Service"],
    snapshots: Ref.Ref<ReadonlyArray<Record<string, unknown>>>,
  ) => Effect.Effect<A, E>,
) => {
  const registry = Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
    getInstance: () => Effect.succeed(instance as never),
  });
  return Effect.gen(function* () {
    const providersRef = yield* Ref.make(providerList as ReadonlyArray<Record<string, unknown>>);
    const providerRegistry = Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Ref.get(providersRef) as never,
      setProviderMaintenanceActionState: (input) =>
        Ref.updateAndGet(providersRef, (providers) =>
          providers.map((candidate) =>
            candidate.instanceId === input.instanceId
              ? { ...candidate, [input.action]: input.state ?? undefined }
              : candidate,
          ),
        ) as never,
    });
    return yield* Effect.gen(function* () {
      return yield* body(yield* PersonalProviders, providersRef);
    }).pipe(
      Effect.provide(
        PersonalProvidersV2Live.pipe(Layer.provide(Layer.merge(registry, providerRegistry))),
      ),
    );
  });
};

describe("PersonalProvidersV2 smoke test and usage", () => {
  const provider = { instanceId, installed: true, status: "ready" };

  it.effect("runs the smoke test as one structured call on the requested model", () => {
    const asked: Array<Record<string, unknown>> = [];
    return withRegistries(
      instanceWith((input) => {
        asked.push(input as Record<string, unknown>);
        return Effect.succeed({ ok: true });
      }),
      [provider],
      (providers) =>
        Effect.gen(function* () {
          const test = yield* providers.smokeTestFor(instanceId);
          yield* Option.getOrThrow(test)({ model: "claude-haiku-5-5" });
          expect(asked).toHaveLength(1);
          expect(asked[0]?.modelSelection).toEqual({ instanceId, model: "claude-haiku-5-5" });
        }),
    );
  });

  it.effect("fails the smoke test when the provider call fails", () =>
    withRegistries(
      instanceWith(() => Effect.fail(new TextGenerationError({ operation: "smoke", detail: "x" }))),
      [provider],
      (providers) =>
        Effect.gen(function* () {
          const test = yield* providers.smokeTestFor(instanceId);
          const outcome = yield* Effect.exit(Option.getOrThrow(test)({ model: "m" }));
          expect(outcome._tag).toBe("Failure");
        }),
    ),
  );

  it.effect("returns no smoke test for a missing instance", () =>
    withRegistries(undefined, [provider], (providers) =>
      Effect.gen(function* () {
        expect(Option.isNone(yield* providers.smokeTestFor(instanceId))).toBe(true);
      }),
    ),
  );

  it.effect("shows a stored smoke check on the listed provider until it is cleared", () =>
    withRegistries(undefined, [provider], (providers) =>
      Effect.gen(function* () {
        const check = { status: "passed", version: "1.0.0", checkedAt: null, message: null };
        yield* providers.setSmokeCheck(instanceId, check as never);
        expect((yield* providers.listProviders())[0]?.smokeCheck).toEqual(check);
        yield* providers.setSmokeCheck(instanceId, null);
        expect((yield* providers.listProviders())[0]?.smokeCheck).toBeUndefined();
      }),
    ),
  );

  it.effect("invalidating usage refreshes the instance's usage snapshot", () => {
    const refreshed: Array<{ readonly fresh?: boolean } | undefined> = [];
    return withRegistries(
      {
        instanceId,
        snapshot: {
          refreshUsage: (options?: { readonly fresh?: boolean }) =>
            Effect.sync(() => void refreshed.push(options)),
        },
      },
      [provider],
      (providers) =>
        Effect.gen(function* () {
          yield* providers.invalidateUsage(instanceId);
          // A user's refresh, so the provider reads past its throttle.
          expect(refreshed).toEqual([{ fresh: true }]);
        }),
    );
  });
});

// Fork wiring (hbots 1.67.93): provider updates wait while an instance's
// sign-in is open. An upstream merge that drops `signInOpen` from the auth
// controller would make every update stop waiting without an error.
describe("PersonalProvidersV2 sign-in state", () => {
  it.effect("reads the instance's own auth controller, and false when it has none", () =>
    Effect.gen(function* () {
      const open = yield* withProviders(
        () => Effect.succeed({ instanceId, auth: { signInOpen: Effect.succeed(true) } } as never),
        (providers) => providers.signInOpen!(instanceId),
      );
      expect(open).toBe(true);
      const none = yield* withProviders(
        () => Effect.succeed({ instanceId } as never),
        (providers) => providers.signInOpen!(instanceId),
      );
      expect(none).toBe(false);
      const missing = yield* withProviders(
        () => Effect.succeed(undefined),
        (providers) => providers.signInOpen!(instanceId),
      );
      expect(missing).toBe(false);
    }),
  );
});

describe("PersonalProvidersV2 start-up wait", () => {
  const checking = { instanceId, installed: false, status: "warning" };
  const ready = { instanceId, installed: true, status: "ready" };
  const wait = {
    until: (list: ReadonlyArray<{ readonly status: string }>) =>
      list.some((provider) => provider.status === "ready"),
  };

  it.effect("answers with the provider that became ready, whoever listed before", () =>
    withRegistries(undefined, [checking], (providers, snapshots) =>
      Effect.gen(function* () {
        // Another reader takes the one "first list" wait; the seed must not depend on it.
        const other = yield* Effect.forkChild(providers.listProviders());
        const waiting = yield* Effect.forkChild(providers.listProviders(wait));
        yield* TestClock.adjust("5 seconds");
        expect(waiting.pollUnsafe()).toBeUndefined();
        yield* Ref.set(snapshots, [ready]);
        yield* TestClock.adjust("1 second");
        expect((yield* Fiber.join(waiting))[0]?.status).toBe("ready");
        yield* Fiber.join(other);
      }),
    ),
  );

  it.effect("holds callers for one 20 s window, then answers at once", () =>
    withRegistries(undefined, [checking], (providers) =>
      Effect.gen(function* () {
        const first = yield* Effect.forkChild(providers.listProviders(wait));
        yield* TestClock.adjust("15 seconds");
        const second = yield* Effect.forkChild(providers.listProviders(wait));
        yield* TestClock.adjust("4 seconds");
        expect(first.pollUnsafe()).toBeUndefined();
        expect(second.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust("1 second");
        expect((yield* Fiber.join(first))[0]?.status).toBe("warning");
        expect((yield* Fiber.join(second))[0]?.status).toBe("warning");
        expect((yield* providers.listProviders(wait))[0]?.status).toBe("warning");
      }),
    ),
  );

  it.effect("gives up after atMostMillis", () =>
    withRegistries(undefined, [checking], (providers) =>
      Effect.gen(function* () {
        const waiting = yield* Effect.forkChild(
          providers.listProviders({ ...wait, atMostMillis: 3_000 }),
        );
        yield* TestClock.adjust("3 seconds");
        expect((yield* Fiber.join(waiting)).length).toBe(1);
      }),
    ),
  );
});
