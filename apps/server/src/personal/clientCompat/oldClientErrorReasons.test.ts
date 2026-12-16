/**
 * hbots hold old-phone error reasons (phone compat for 1.68.2 and 1.68.3).
 *
 * Upstream nightly 20261216.6303 added `preview_open_failed` to
 * EnvironmentInternalErrorReason and `push_hook_failed` to
 * GitCommandFailureReason. Phones on 1.68.2 and 1.68.3 ship the frozen lists
 * below. These tests prove those phones still read every server message that
 * can carry a new value, and fail when upstream adds a reason nobody reviewed:
 *
 * - GitCommandError.reason uses ForwardCompatibleOptional in 1.68.2, 1.68.3
 *   and now, so an old phone reads an unknown reason as absent and keeps the
 *   rest of the error. A new git reason is therefore safe.
 * - EnvironmentInternalError.reason is a strict literal union. A new reason is
 *   only safe when it comes from an endpoint the old phones never call. Any
 *   new reason must be listed in NEW_ENDPOINT_ONLY_REASONS with the one file
 *   that raises it, after checking that 1.68.3's contracts lack that endpoint.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  ForwardCompatibleOptional,
  GitCommandError,
  GitCommandFailureReason,
  EnvironmentInternalErrorReason,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

/** GitCommandFailureReason in 1.68.2 (9d93492cf847) and 1.68.3 (8fff18b83482). */
const GIT_REASONS_1_68_3 = [
  "authentication_failed",
  "branch_already_exists",
  "branch_checked_out_in_worktree",
  "config_locked",
  "host_key_unverified",
  "not_a_repository",
  "path_already_exists",
  "push_rejected_by_remote",
  "push_rejected_non_fast_forward",
  "ref_name_conflict",
  "ref_not_found",
  "remote_unreachable",
  "tag_would_be_clobbered",
] as const;

/** EnvironmentInternalErrorReason in 1.68.3 (8fff18b83482). */
const ENVIRONMENT_REASONS_1_68_3 = [
  "bootstrap_validation_failed",
  "browser_session_issuance_failed",
  "browser_session_cookie_failed",
  "access_token_issuance_failed",
  "websocket_ticket_issuance_failed",
  "pairing_credential_issuance_failed",
  "pairing_links_load_failed",
  "pairing_link_revoke_failed",
  "client_sessions_load_failed",
  "client_session_revoke_failed",
  "connect_device_approve_failed",
  "connect_device_revoke_failed",
  "project_snapshot_failed",
  "project_mutation_failed",
  "orchestration_snapshot_failed",
  "orchestration_thread_snapshot_failed",
  "orchestration_thread_bounded_snapshot_failed",
  "orchestration_thread_history_failed",
  "internal_error",
] as const;

/**
 * Reasons added after 1.68.3, each with the only server file allowed to raise
 * it. That file must serve an endpoint 1.68.3 phones do not have.
 */
const NEW_ENDPOINT_ONLY_REASONS: Record<string, string> = {
  // POST /api/preview/open (upstream terminal browser pages). 1.68.3's
  // EnvironmentHttpApi has no preview group, and the feature is held off.
  preview_open_failed: "preview/http.ts",
};

const serverSrc = NodePath.resolve(import.meta.dirname, "../..");

const listServerSources = (dir: string): string[] =>
  NodeFS.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = NodePath.join(dir, entry.name);
    if (entry.isDirectory()) return listServerSources(full);
    return entry.name.endsWith(".ts") && !entry.name.includes(".test.") ? [full] : [];
  });

describe("old phone error reasons", () => {
  it("1.68.3 phones read a GitCommandError with a reason they do not know", () => {
    const newReasons = GitCommandFailureReason.literals.filter(
      (reason) => !(GIT_REASONS_1_68_3 as readonly string[]).includes(reason),
    );
    expect(newReasons).toContain("push_hook_failed");

    // The old phone's GitCommandError: same fields, its own frozen reason list.
    const OldGitCommandError = Schema.Struct({
      ...GitCommandError.fields,
      reason: ForwardCompatibleOptional(Schema.Literals(GIT_REASONS_1_68_3)),
    });
    const encodeNew = Schema.encodeUnknownSync(Schema.toCodecJson(GitCommandError));
    const decodeOld = Schema.decodeUnknownSync(Schema.toCodecJson(OldGitCommandError));

    for (const reason of newReasons) {
      const wire = JSON.parse(
        JSON.stringify(
          encodeNew(
            new GitCommandError({
              operation: "push",
              command: "git push",
              cwd: "/repo",
              exitCode: 1,
              reason,
              detail: "pre-push hook failed",
            }),
          ),
        ),
      );
      expect(wire.reason).toBe(reason);
      const decoded = decodeOld(wire);
      expect(decoded.reason).toBeUndefined();
      expect(decoded.detail).toBe("pre-push hook failed");
      expect(decoded.operation).toBe("push");
    }

    // Known reasons still come through.
    const known = decodeOld(
      encodeNew(
        new GitCommandError({
          operation: "push",
          command: "git push",
          cwd: "/repo",
          reason: "push_rejected_by_remote",
          detail: "rejected",
        }),
      ),
    );
    expect(known.reason).toBe("push_rejected_by_remote");
  });

  it("every EnvironmentInternalErrorReason after 1.68.3 is reviewed as new-endpoint only", () => {
    const newReasons = EnvironmentInternalErrorReason.literals.filter(
      (reason) => !(ENVIRONMENT_REASONS_1_68_3 as readonly string[]).includes(reason),
    );
    // A reason added upstream needs a review entry here before it ships.
    expect([...newReasons].toSorted()).toEqual(Object.keys(NEW_ENDPOINT_ONLY_REASONS).toSorted());
    // A reason removed upstream would break nothing on old phones, but the
    // frozen list must still describe what they decode.
    for (const reason of ENVIRONMENT_REASONS_1_68_3) {
      expect(EnvironmentInternalErrorReason.literals).toContain(reason);
    }
  });

  it("new environment reasons are raised only from their reviewed endpoint", () => {
    const raisedBy = new Map<string, string[]>();
    for (const file of listServerSources(serverSrc)) {
      const text = NodeFS.readFileSync(file, "utf8");
      for (const reason of Object.keys(NEW_ENDPOINT_ONLY_REASONS)) {
        if (text.includes(`"${reason}"`)) {
          const relative = NodePath.relative(serverSrc, file).split(NodePath.sep).join("/");
          raisedBy.set(reason, [...(raisedBy.get(reason) ?? []), relative]);
        }
      }
    }
    for (const [reason, file] of Object.entries(NEW_ENDPOINT_ONLY_REASONS)) {
      expect(raisedBy.get(reason) ?? []).toEqual([file]);
    }
  });
});
