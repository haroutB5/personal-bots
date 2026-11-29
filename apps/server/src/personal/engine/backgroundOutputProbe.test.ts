import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "@effect/vitest";

import { makeBackgroundOutputProbe } from "./backgroundOutputProbe.ts";

const roots: Array<string> = [];

const makeRoot = () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "bg-output-probe-"));
  roots.push(root);
  return root;
};

const writeOutput = (
  root: string,
  project: string,
  session: string,
  taskId: string,
  at: number,
) => {
  const tasks = NodePath.join(root, project, session, "tasks");
  NodeFS.mkdirSync(tasks, { recursive: true });
  const file = NodePath.join(tasks, `${taskId}.output`);
  NodeFS.writeFileSync(file, "line\n");
  NodeFS.utimesSync(file, at / 1000, at / 1000);
  return file;
};

afterEach(() => {
  for (const root of roots.splice(0)) NodeFS.rmSync(root, { recursive: true, force: true });
});

describe("makeBackgroundOutputProbe", () => {
  it("reads the newest mtime among the named tasks' output files", async () => {
    const root = makeRoot();
    writeOutput(root, "-home-proj", "session-a", "bgate1", 1_700_000_000_000);
    writeOutput(root, "-home-proj", "session-b", "bgate2", 1_700_000_600_000);
    writeOutput(root, "-other", "session-c", "unrelated", 1_800_000_000_000);
    const probe = makeBackgroundOutputProbe(root);
    expect(await probe.newestOutputMs(["bgate1"])).toBe(1_700_000_000_000);
    expect(await probe.newestOutputMs(["bgate1", "bgate2"])).toBe(1_700_000_600_000);
  });

  it("follows a file as it keeps being written", async () => {
    const root = makeRoot();
    const file = writeOutput(root, "p", "s", "bgate", 1_700_000_000_000);
    const probe = makeBackgroundOutputProbe(root);
    expect(await probe.newestOutputMs(["bgate"])).toBe(1_700_000_000_000);
    NodeFS.utimesSync(file, 1_700_000_300, 1_700_000_300);
    expect(await probe.newestOutputMs(["bgate"])).toBe(1_700_000_300_000);
  });

  it("returns null for no root, no files, and ids that are not plain tokens", async () => {
    const root = makeRoot();
    writeOutput(root, "p", "s", "real", 1_700_000_000_000);
    expect(await makeBackgroundOutputProbe(undefined).newestOutputMs(["real"])).toBeNull();
    const probe = makeBackgroundOutputProbe(root);
    expect(await probe.newestOutputMs([])).toBeNull();
    expect(await probe.newestOutputMs(["missing"])).toBeNull();
    expect(await probe.newestOutputMs(["../p/s/tasks/real", "a/b"])).toBeNull();
    expect(
      await makeBackgroundOutputProbe(NodePath.join(root, "absent")).newestOutputMs(["real"]),
    ).toBeNull();
  });

  it("searches again for a missing id only after the retry window", async () => {
    const root = makeRoot();
    let now = 1_000_000;
    const probe = makeBackgroundOutputProbe(root, { now: () => now });
    expect(await probe.newestOutputMs(["late"])).toBeNull();
    writeOutput(root, "p", "s", "late", 1_700_000_000_000);
    now += 60_000;
    expect(await probe.newestOutputMs(["late"])).toBeNull();
    now += 61_000;
    expect(await probe.newestOutputMs(["late"])).toBe(1_700_000_000_000);
  });

  it("finds a file again after it moves", async () => {
    const root = makeRoot();
    const file = writeOutput(root, "p", "s1", "moving", 1_700_000_000_000);
    const probe = makeBackgroundOutputProbe(root);
    expect(await probe.newestOutputMs(["moving"])).toBe(1_700_000_000_000);
    NodeFS.rmSync(file);
    writeOutput(root, "p", "s2", "moving", 1_700_000_900_000);
    expect(await probe.newestOutputMs(["moving"])).toBeNull();
    expect(await probe.newestOutputMs(["moving"])).toBe(1_700_000_900_000);
  });
});
