import type { PersonalBot, ServerProvider } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  accountRemovalBlockedText,
  botsBlockingAccountRemoval,
  isFirstProviderAccount,
  providerAccountNameProblem,
  providerAccountRows,
  supportsProviderAccounts,
} from "./providerAccounts.ts";

const NOW = Date.parse("2026-12-10T12:00:00.000Z");

const snapshot = (
  instanceId: string,
  options: {
    readonly displayName?: string;
    readonly signedIn?: boolean;
    readonly email?: string;
    readonly installed?: boolean;
    readonly enabled?: boolean;
    readonly session?: number;
  } = {},
) =>
  ({
    instanceId,
    driver: instanceId.startsWith("antigravity") ? "antigravity" : "codex",
    ...(options.displayName === undefined ? {} : { displayName: options.displayName }),
    enabled: options.enabled ?? true,
    installed: options.installed ?? true,
    status: "ready",
    version: "1.5.13",
    checkedAt: "2026-12-10T11:59:00.000Z",
    auth: options.signedIn
      ? { status: "authenticated", ...(options.email ? { email: options.email } : {}) }
      : { status: "unauthenticated" },
    models: [],
    slashCommands: [],
    skills: [],
    ...(options.session === undefined
      ? {}
      : {
          usageLimits: {
            checkedAt: "2026-12-10T11:59:00.000Z",
            windows: [
              {
                id: "gemini-5h",
                label: "Gemini · 5-hour",
                kind: "session",
                usedPercent: options.session,
              },
              { id: "gemini-weekly", label: "Gemini · Weekly", kind: "weekly", usedPercent: 9 },
            ],
          },
        }),
  }) as unknown as ServerProvider;

const bot = (name: string, sortOrder: number, refs: Partial<Record<string, string>>) =>
  ({
    name,
    sortOrder,
    modelSelection: { instanceId: refs.own ?? "codex", model: "m" },
    ...(refs.fallback
      ? { fallback: { enabled: false, modelSelection: { instanceId: refs.fallback, model: "m" } } }
      : {}),
    ...(refs.schedule
      ? { schedule: { enabled: false, modelSelection: { instanceId: refs.schedule, model: "m" } } }
      : {}),
    ...(refs.active
      ? { fallbackActive: { modelSelection: { instanceId: refs.active, model: "m" } } }
      : {}),
  }) as unknown as PersonalBot;

describe("provider accounts", () => {
  it("is offered for Antigravity only", () => {
    expect(supportsProviderAccounts("antigravity")).toBe(true);
    expect(supportsProviderAccounts("codex")).toBe(false);
    expect(isFirstProviderAccount("antigravity", "antigravity")).toBe(true);
    expect(isFirstProviderAccount("antigravity-work-ab12", "antigravity")).toBe(false);
  });

  it("lists each account with its own sign-in and usage, first account first", () => {
    const rows = providerAccountRows(
      [
        snapshot("codex", { signedIn: true }),
        snapshot("antigravity-work-ab12", { displayName: "Gemini work" }),
        snapshot("antigravity", { signedIn: true, email: "me@example.com", session: 12 }),
        snapshot("antigravity-alt-cd34", { displayName: "Alt", signedIn: true, enabled: false }),
      ],
      "antigravity",
      NOW,
    );
    expect(rows).toEqual([
      {
        instanceId: "antigravity",
        label: "Antigravity",
        first: true,
        signedIn: true,
        status: "Signed in · me@example.com",
        usage: "Used 5-hour 12% · week 9%",
      },
      {
        instanceId: "antigravity-alt-cd34",
        label: "Alt",
        first: false,
        signedIn: true,
        status: "Signed in · off",
        usage: null,
      },
      {
        instanceId: "antigravity-work-ab12",
        label: "Gemini work",
        first: false,
        signedIn: false,
        status: "Not signed in",
        usage: null,
      },
    ]);
  });

  it("checks a typed name", () => {
    const rows = [
      { instanceId: "antigravity", label: "Antigravity" },
      { instanceId: "antigravity-work-ab12", label: "Gemini work" },
    ];
    expect(providerAccountNameProblem("  ", rows, null)).toBe("Type a name for the account.");
    expect(providerAccountNameProblem("x".repeat(41), rows, null)).toBe(
      "Keep the name to 40 characters.",
    );
    expect(providerAccountNameProblem("gemini  WORK", rows, null)).toBe(
      "Another account is already called gemini  WORK.",
    );
    expect(providerAccountNameProblem("Gemini work", rows, "antigravity-work-ab12")).toBeNull();
    expect(providerAccountNameProblem("Gemini – home", rows, null)).toBeNull();
  });

  it("names every bot that still uses the account, even with fallback or schedule off", () => {
    const bots = [
      bot("BabyNeon", 2, { own: "antigravity-work-ab12" }),
      bot("Neon", 1, { own: "antigravity" }),
      bot("Mox", 3, { fallback: "antigravity-work-ab12" }),
      bot("Pip", 4, { schedule: "antigravity-work-ab12" }),
      bot("Zed", 5, { active: "antigravity-work-ab12" }),
    ];
    const users = botsBlockingAccountRemoval("antigravity-work-ab12", bots);
    expect(users).toEqual(["BabyNeon", "Mox", "Pip", "Zed"]);
    expect(botsBlockingAccountRemoval("antigravity-alt-cd34", bots)).toEqual([]);
    expect(accountRemovalBlockedText("Gemini work", ["BabyNeon"])).toBe(
      "BabyNeon uses Gemini work. Move it to another account first, then remove it.",
    );
    expect(accountRemovalBlockedText("Gemini work", ["BabyNeon", "Mox", "Pip"])).toBe(
      "BabyNeon, Mox and Pip use Gemini work. Move them to another account first, then remove it.",
    );
  });
});
