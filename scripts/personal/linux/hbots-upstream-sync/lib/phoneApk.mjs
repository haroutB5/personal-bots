// The emulator build of the phone app people have now, for the old-phone check. Each release leaves
// hbots-<version>-x86_64.apk in its QA folder (qa/<release>/, new-phone/ or old-phone/). A fixed path went
// stale once (its folder was cleaned up), the check was skipped, and the report still said "old phone OK".
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const NAME = /^hbots-(\d+)\.(\d+)\.(\d+)-x86_64\.apk$/;
const compare = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
const list = (dir) => {
  try {
    return NodeFS.readdirSync(dir);
  } catch {
    return [];
  }
};

/** The version= line of a release's VERSION file, or "". */
export const releaseVersion = (text) => /^version=(\d+\.\d+\.\d+)$/m.exec(text)?.[1] ?? "";

/** The live version's build, else the newest older one (exact false), else null. Never a newer one. */
export function findPhoneApk(qaRoot, liveVersion) {
  const live = String(liveVersion).trim().split(".").map(Number);
  if (live.length !== 3 || live.some((n) => !Number.isInteger(n))) return null;
  let best = null;
  for (const release of list(qaRoot)) {
    for (const sub of ["", "new-phone", "old-phone"]) {
      const dir = NodePath.join(qaRoot, release, sub);
      for (const name of list(dir)) {
        const m = NAME.exec(name);
        if (!m) continue;
        const version = m.slice(1).map(Number);
        if (compare(version, live) > 0 || (best && compare(version, best.version) <= 0)) continue;
        best = { version, path: NodePath.join(dir, name) };
      }
    }
  }
  if (!best) return null;
  return {
    path: best.path,
    version: best.version.join("."),
    exact: compare(best.version, live) === 0,
  };
}

/** The old-phone result in words for the ready message. Only a real pass reads as OK. */
export function phoneCheckText(check) {
  if (check?.code === 0 && check.verdict === "pass")
    return `old phone OK${check.version ? ` (${check.version})` : ""}`;
  return `old phone NOT CHECKED (${check?.skipped ?? "no result"})`;
}
