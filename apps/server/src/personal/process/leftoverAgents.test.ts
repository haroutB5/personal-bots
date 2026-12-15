import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";

import { leftoverStopDecision } from "./leftoverAgents.ts";

describe("leftoverStopDecision", () => {
  it("stops only under hbots.service, and never for a test process on the live state dir", () => {
    const throwaway = NodePath.join(NodeOS.tmpdir(), "t3-agent-scope-test");
    const live = NodePath.join(NodeOS.homedir(), ".personal-bots", "dev");
    const serviceCgroup =
      "0::/user.slice/user-1000.slice/user@1000.service/app.slice/hbots.service\n";

    expect(leftoverStopDecision(throwaway, {}, serviceCgroup)).toEqual({ stop: true });
    expect(
      leftoverStopDecision(throwaway, {}, "0::/user.slice/user-1000.slice/session-1.scope"),
    ).toEqual({ stop: false, reason: "not running under hbots.service" });
    // A process a bot launched inherits INVOCATION_ID but lives in another cgroup.
    expect(
      leftoverStopDecision(
        live,
        { INVOCATION_ID: "x" },
        "0::/user.slice/user-1000.slice/user@1000.service/app.slice/agent-1.scope\n",
      ),
    ).toEqual({ stop: false, reason: "not running under hbots.service" });
    expect(leftoverStopDecision(live, { VITEST: "1" }, serviceCgroup)).toEqual({
      stop: false,
      reason: "test process on the live state dir",
    });
    expect(leftoverStopDecision(live, { NODE_ENV: "test" }, serviceCgroup)).toEqual({
      stop: false,
      reason: "test process on the live state dir",
    });
    expect(leftoverStopDecision(live, {}, serviceCgroup)).toEqual({ stop: true });
  });
});
