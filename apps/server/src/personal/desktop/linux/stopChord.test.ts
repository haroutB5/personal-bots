import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { LinuxDesktopDriver } from "./driver.ts";
import type { LinuxSession } from "./session.ts";
import { stopChordEnabled } from "./stopChord.ts";
import { makeFakeWorld, type FakeWorld } from "./testFixtures.ts";

const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "pbstop-"));
const session: LinuxSession = {
  waylandDisplay: "wayland-1",
  xdgRuntimeDir: root,
  hyprlandInstance: "test-instance",
  uid: process.getuid?.() ?? 1000,
};
const holders = NodePath.join(root, "hbots-desktop", "stop.holders");

let world: FakeWorld;
let savedPath: string | undefined;

beforeAll(() => {
  world = makeFakeWorld(root);
  savedPath = process.env.PATH;
  process.env.PATH = `${world.binDir}:${savedPath ?? ""}`;
});

afterAll(() => {
  process.env.PATH = savedPath;
  NodeFS.rmSync(root, { recursive: true, force: true });
});

const server = (stopChord: boolean) =>
  new LinuxDesktopDriver(session, {
    helperDir: NodePath.join(root, "helper"),
    tempDir: NodePath.join(root, "tmp"),
    helperBinary: world.helperPath,
    stopChord,
    log: () => undefined,
  });

/** The binds and unbinds the fake hyprctl has been asked for. */
const calls = (kind: "bind" | "unbind") =>
  NodeFS.readFileSync(world.log, "utf8")
    .split("\n")
    .filter((line) => line.includes(`hl.${kind}(`)).length;

/** An unbind is sent without waiting: give one that was sent time to land. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 500));

describe("stopChordEnabled", () => {
  const home = "/home/someone";
  const live = `${home}/.personal-bots/dev`;

  it("arms only the live data root", () => {
    expect(stopChordEnabled(live, {}, home)).toBe(true);
    expect(stopChordEnabled("/tmp/hbots-tw-qa/data", {}, home)).toBe(false);
    expect(stopChordEnabled(`${home}/.personal-bots/qa`, {}, home)).toBe(false);
  });

  it("never arms from a test process or when turned off", () => {
    expect(stopChordEnabled(live, { VITEST: "true" }, home)).toBe(false);
    expect(stopChordEnabled(live, { NODE_ENV: "test" }, home)).toBe(false);
    expect(stopChordEnabled(live, { PB_DESKTOP_LINUX_STOP_CHORD: "off" }, home)).toBe(false);
    expect(stopChordEnabled("/tmp/x", { PB_DESKTOP_LINUX_STOP_CHORD: "on" }, home)).toBe(false);
  });

  it("does not take a throwaway server's own HOME for the live one", () => {
    const saved = process.env.HOME;
    process.env.HOME = "/tmp/hbots-tw-qa";
    try {
      expect(stopChordEnabled("/tmp/hbots-tw-qa/.personal-bots/dev", {})).toBe(false);
    } finally {
      process.env.HOME = saved;
    }
  });
});

describe("the stop chord bind", () => {
  it("is neither added nor removed by a server that does not arm it", async () => {
    const before = [calls("bind"), calls("unbind")];
    server(false).dispose();
    await settle();
    expect([calls("bind"), calls("unbind")]).toEqual(before);
  });

  it("is removed by the last server holding it, not by one that leaves earlier", async () => {
    const unbound = calls("unbind");
    const first = server(true);
    const second = server(true);
    await expect.poll(() => calls("bind")).toBeGreaterThanOrEqual(2);

    second.dispose();
    await settle();
    expect(calls("unbind")).toBe(unbound);

    first.dispose();
    await expect.poll(() => calls("unbind")).toBe(unbound + 1);
  });

  it("stays while another process holds it, and ignores a dead one's record", async () => {
    const unbound = calls("unbind");
    NodeFS.mkdirSync(holders, { recursive: true });
    const other = NodePath.join(holders, `${process.ppid}-1`);
    const stat = NodeFS.readFileSync(`/proc/${process.ppid}/stat`, "utf8");
    NodeFS.writeFileSync(other, stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]!);
    server(true).dispose();
    await settle();
    expect(calls("unbind")).toBe(unbound);

    // The same pid with another start time is a different process.
    NodeFS.writeFileSync(other, "1");
    server(true).dispose();
    await expect.poll(() => calls("unbind")).toBe(unbound + 1);
    expect(NodeFS.readdirSync(holders)).toEqual([]);
  });
});
