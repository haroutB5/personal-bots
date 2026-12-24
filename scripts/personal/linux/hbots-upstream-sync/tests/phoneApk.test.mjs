import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { findPhoneApk, phoneCheckText, releaseVersion } from "../lib/phoneApk.mjs";

const withQa = (files, fn) => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "phone-apk-"));
  try {
    for (const f of files) {
      NodeFS.mkdirSync(NodePath.dirname(NodePath.join(root, f)), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(root, f), "x");
    }
    fn(root);
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
};
const FILES = [
  "hbots-sync-1.68.9/new-phone/hbots-1.68.9-x86_64.apk",
  "hbots-sync-1.68.13/old-phone/hbots-1.68.12-x86_64.apk",
  "hbots-sync-1.68.13/new-phone/hbots-1.68.13-x86_64.apk",
  "hbots-sync-1.68.13/hbots-1.68.13-arm64-release.apk",
  "hbots-sync-1.68.14/new-phone/hbots-1.68.14-x86_64.apk",
];

NodeTest.test("the live version's build is used, never the candidate's own newer one", () => {
  withQa(FILES, (root) => {
    const found = findPhoneApk(root, "1.68.13\n");
    NodeAssert.equal(found.version, "1.68.13");
    NodeAssert.equal(found.exact, true);
    NodeAssert.match(found.path, /new-phone\/hbots-1\.68\.13-x86_64\.apk$/);
  });
});
NodeTest.test("without the live build, the newest older one is used and marked", () => {
  withQa(FILES.slice(0, 2), (root) => {
    const found = findPhoneApk(root, "1.68.13");
    NodeAssert.equal(found.version, "1.68.12", "1.68.12 is newer than 1.68.9");
    NodeAssert.equal(found.exact, false);
  });
});
NodeTest.test("no usable build gives null", () => {
  withQa(FILES.slice(3), (root) => NodeAssert.equal(findPhoneApk(root, "1.68.13"), null));
  NodeAssert.equal(findPhoneApk("/nonexistent", "1.68.13"), null);
  withQa(FILES, (root) => NodeAssert.equal(findPhoneApk(root, "?"), null));
});
NodeTest.test("only a real pass reads as OK", () => {
  NodeAssert.equal(
    phoneCheckText({ code: 0, verdict: "pass", version: "1.68.13" }),
    "old phone OK (1.68.13)",
  );
  for (const check of [undefined, {}, { skipped: "--skip-emulator" }, { code: 0, verdict: "setup" }])
    NodeAssert.match(phoneCheckText(check), /NOT CHECKED/);
});
NodeTest.test("the version comes from the release's VERSION file", () => {
  NodeAssert.equal(releaseVersion("version=1.68.13\nrelease=86bd3c9a2064\ncli=t3 v0.1.17\n"), "1.68.13");
  NodeAssert.equal(releaseVersion("cli=t3 v0.1.17\n"), "");
});
