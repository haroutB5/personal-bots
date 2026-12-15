// --migrations-already-applied: an earlier activation of the same release migrated the live database and was
// rolled back for another reason (1.68.0, 15 Dec 2026), so the next start runs no migration. The startup log
// checks must accept that only with the flag, and never a log that migrates to another level.
import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { checksB } from "../lib/verify.mjs";
import { assertParams } from "../lib/options.mjs";
import { liveMigrationBefore } from "../lib/guards.mjs";

const START = [
  "[02:56:59.612] INFO (#90): stall recorder on",
  "  profiler: 'continuous'",
  "[02:56:59.615] INFO (#91): claude sdk warning filter installed",
  "[02:56:59.623] INFO (#33): SQLite connection mode: worker (statev2.sqlite)",
  "[02:57:00.611] INFO (#809): Listening on http://127.0.0.1:38472",
];
const RAN = (ids) => [
  "[01:39:03.455] INFO (#33): Migrations ran successfully",
  "  migrations: [",
  ...ids.map((id) => `    '${id}_Step',`),
  "  ]",
];

const check = (logLines, flags = {}) => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mig-applied-"));
  try {
    const serverLog = NodePath.join(dir, "server.log");
    NodeFS.writeFileSync(serverLog, `${logLines.join("\n")}\n`);
    const a = { "migration-before": "171", "migration-after": "215", ...flags };
    const result = {};
    const notes = [];
    checksB({}, a, { serverLog, logByte: 0 }, result, (n) => notes.push(n));
    return { result, notes };
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
};
const FLAG = { "migrations-already-applied": true };

NodeTest.describe("--migrations-already-applied", () => {
  NodeTest.it("a start with no migration fails without the flag, as the 02:59 run did", () => {
    NodeAssert.throws(
      () => check(START),
      /does not show migrations reaching 215 \(ran=false, ids=none\)/,
    );
  });

  NodeTest.it(
    "a start with no migration and no migration or SQL trouble passes with the flag",
    () => {
      const { result, notes } = check(START, FLAG);
      NodeAssert.equal(result.migrationEvidence, "already-applied");
      NodeAssert.equal(result.migrationTroubleLines, 0);
      NodeAssert.ok(
        notes.some((n) => /--migrations-already-applied, the startup log ran no migration/.test(n)),
      );
    },
  );

  NodeTest.it(
    "rejects a log that runs migrations to another level, with or without the flag",
    () => {
      NodeAssert.throws(
        () => check([...START, ...RAN([216, 217])], FLAG),
        /reaching 215 \(ran=true, ids=216,217\)/,
      );
      NodeAssert.throws(
        () => check([...START, ...RAN([172, 173])], FLAG),
        /reaching 215 \(ran=true, ids=172,173\)/,
      );
      NodeAssert.throws(() => check([...START, ...RAN([216])]), /reaching 215/);
    },
  );

  NodeTest.it(
    "still accepts a start that migrates to 215 itself, and says the flag was not needed",
    () => {
      const { result, notes } = check([...START, ...RAN([172, 215])], FLAG);
      NodeAssert.equal(result.migrationEvidence, "ran");
      NodeAssert.ok(notes.some((n) => /ran the migrations itself/.test(n)));
    },
  );

  NodeTest.it(
    "rejects a no-migration start whose log shows a started, diverging or failed migration",
    () => {
      for (const line of [
        "[02:57:00.100] INFO (#33): Upgrading database (1 of 44)",
        "[02:57:00.100] WARN (#90): Database migration history diverges from this build; recorded migration ids are skipped",
        "[02:57:00.100] WARN (#33): query failed: no such column: fold_planning",
      ])
        NodeAssert.throws(
          () => check([...START, line], FLAG),
          /--migrations-already-applied: the startup log ran no migration but has 1/,
        );
    },
  );

  NodeTest.it(
    "needs a migration change and moves the expected backup level to --migration-after",
    () => {
      const a = {
        release: "a9a2a9380ff6",
        rollback: "2c1974a8e0b7",
        "main-sha": "c".repeat(40),
        version: "1.68.0",
        "notify-thread": "759552c5-0b8c-4680-8cc6-5c7487c8081e",
        "migration-before": "171",
        "migration-after": "215",
        "backup-keep": "3",
        summary: "",
      };
      NodeAssert.equal(liveMigrationBefore(a), 171);
      NodeAssert.equal(liveMigrationBefore({ ...a, ...FLAG }), 215);
      NodeAssert.doesNotThrow(() => assertParams({ ...a, ...FLAG }, "dryrun"));
      NodeAssert.throws(
        () => assertParams({ ...a, ...FLAG, "migration-before": "215" }, "dryrun"),
        /--migrations-already-applied needs a migration change/,
      );
    },
  );
});
