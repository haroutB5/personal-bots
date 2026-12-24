import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { FORK_CONTRACTS_BARREL_PATHS } from "../../../../../oxlint-plugin-t3code/fork-contracts-barrel-paths.ts";

const root = NodePath.resolve(import.meta.dirname, "../../../../..");
const contracts = NodePath.join(root, "packages/contracts");
const forkPaths = Object.values(FORK_CONTRACTS_BARREL_PATHS).flat();
const barrelImport = /(?:from|import)\s*\(?\s*["']@t3tools\/contracts["']/;

const sourceFiles = (folder: string): ReadonlyArray<string> =>
  NodeFS.readdirSync(NodePath.join(root, folder), { withFileTypes: true }).flatMap((entry) => {
    const path = `${folder}/${entry.name}`;
    if (entry.isDirectory()) {
      return /^(?:node_modules|dist|build|android|ios|\..*)$/.test(entry.name)
        ? []
        : sourceFiles(path);
    }
    return /\.tsx?$/.test(entry.name) ? [path] : [];
  });

// Upstream deleted the contracts index in 22d0e1d6e1b. We keep it for our own files until they
// have moved to module paths, so a sync must not drop it, and upstream's files must not use it.
describe("the shared contracts index", () => {
  it("still exists and exports our personal modules", () => {
    const manifest = JSON.parse(
      NodeFS.readFileSync(NodePath.join(contracts, "package.json"), "utf8"),
    ) as { readonly exports: Record<string, unknown> };
    expect(manifest.exports).toHaveProperty(["."]);
    expect(NodeFS.readFileSync(NodePath.join(contracts, "src/index.ts"), "utf8")).toContain(
      "personal",
    );
  });

  it("is imported only by the fork files on the list", () => {
    const offenders = ["apps/server/src", "apps/web/src", "apps/hbots-mobile", "packages"]
      .flatMap(sourceFiles)
      .filter((path) => !forkPaths.some((pattern) => NodePath.matchesGlob(path, pattern)))
      .filter((path) => barrelImport.test(NodeFS.readFileSync(NodePath.join(root, path), "utf8")));
    expect(offenders).toEqual([]);
  });
});
