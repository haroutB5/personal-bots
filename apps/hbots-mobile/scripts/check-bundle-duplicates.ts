// @effect-diagnostics nodeBuiltinImport:off - Local release check, runs on the build machine.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { unexpectedDuplicates } from "./bundleDuplicates.ts";

const file = process.argv[2];
if (file === undefined) {
  console.error("Usage: node check-bundle-duplicates.ts <metro-source-map>");
  process.exit(2);
}

const map = JSON.parse(NodeFS.readFileSync(file, "utf8")) as { sources?: unknown };
if (!Array.isArray(map.sources) || !map.sources.every((source) => typeof source === "string")) {
  console.error(`FAIL ${file} has no Metro sources array`);
  process.exit(2);
}

// Metro source paths are relative to the repo root; compare real locations (the gate does too).
const repoRoot = NodePath.resolve(import.meta.dirname, "../../..");
const realSource = (source: string): string => {
  try {
    const real = NodeFS.realpathSync(NodePath.join(repoRoot, source));
    return `/${NodePath.relative(repoRoot, real).split(NodePath.sep).join("/")}`;
  } catch {
    return source;
  }
};
const duplicates = unexpectedDuplicates(map.sources.map(realSource));
for (const duplicate of duplicates) {
  console.log(`FAIL ${duplicate.name} is bundled from ${String(duplicate.roots.length)} roots`);
  for (const root of duplicate.roots) {
    console.log(`       ${String(root.files)} files ${root.root}`);
  }
}
console.log(
  duplicates.length === 0
    ? `ok   ${String(map.sources.length)} modules, every package from one root (known pairs aside)`
    : `${String(duplicates.length)} duplicated package(s)`,
);
process.exit(duplicates.length === 0 ? 0 : 1);
