import type { PersonalTaskWorkRecord } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { cardWorkRecord, workRecordIsEmpty } from "./workRecordModel";

const record = (overrides: Partial<PersonalTaskWorkRecord> = {}): PersonalTaskWorkRecord => ({
  objective: "Ship the parser",
  decisions: [],
  evidence: [],
  outstanding: [],
  nextStep: "",
  lastStatus: null,
  lastResult: "",
  updates: [],
  updatedAt: "2026-11-05T10:00:00.000Z",
  ...overrides,
});

describe("workRecordIsEmpty", () => {
  it("is empty only when nothing but the objective is there", () => {
    expect(workRecordIsEmpty(record())).toBe(true);
    expect(workRecordIsEmpty(record({ nextStep: "Open the PR" }))).toBe(false);
    expect(workRecordIsEmpty(record({ decisions: ["Use the shared client"] }))).toBe(false);
    expect(workRecordIsEmpty(record({ evidence: [{ label: "log", ref: "/tmp/a.log" }] }))).toBe(
      false,
    );
    expect(workRecordIsEmpty(record({ lastResult: "Built and pushed" }))).toBe(false);
  });
});

describe("cardWorkRecord (1.67.73)", () => {
  // Built at run time so no scanner takes it for a real key.
  const key = ["gh", "p_", "Zq9Xw8Vu7Ts6Rq5Po4Nm3Lk2Jh1Gf0Ed9Cb8A"].join("");

  it("masks what a bot wrote into the record, in every field the card shows", () => {
    const shown = cardWorkRecord(
      record({
        objective: `Deploy with GH_TOKEN=${key}`,
        decisions: [`Ran GH_TOKEN=${key} ./deploy.sh`],
        evidence: [{ label: "CI run", ref: "https://qa:pw77x@ci.example.com/job/42" }],
        outstanding: ["curl -u admin:pw77x https://x.example"],
        nextStep: "mysql --password pw77x -u root",
        lastResult: `pushed with ${key}`,
        updates: [{ at: "2026-11-05T10:00:00.000Z", text: `used ${key}` }],
      }),
    );
    const text = JSON.stringify(shown);
    expect(text).not.toContain(key);
    expect(text).not.toContain("pw77x");
    expect(shown.decisions).toEqual(["Ran [hidden] ./deploy.sh"]);
    expect(shown.nextStep).toBe("mysql --password [hidden] -u root");
    expect(shown.evidence[0]?.label).toBe("CI run");
  });

  it("leaves a plain record as it is", () => {
    const plain = record({ decisions: ["Use the shared client"], nextStep: "Open the PR" });
    expect(cardWorkRecord(plain)).toEqual(plain);
  });
});
