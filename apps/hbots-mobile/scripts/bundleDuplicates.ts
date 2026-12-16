export interface DuplicateRoot {
  readonly root: string;
  readonly files: number;
}

export interface DuplicatePackage {
  readonly name: string;
  readonly roots: ReadonlyArray<DuplicateRoot>;
}

interface PackageCopy {
  readonly name: string;
  readonly root: string;
}

const NODE_MODULES = "/node_modules/";
const WORKSPACE_PACKAGE = /^\/(?:apps|packages)\/([^/]+)\//u;
const PNPM_INTERNALS = new Set([".bin", ".cache", ".pnpm"]);

function copyOf(source: string): PackageCopy | null {
  const at = source.lastIndexOf(NODE_MODULES);
  if (at >= 0) {
    const segments = source.slice(at + NODE_MODULES.length).split("/");
    const first = segments[0];
    if (first === undefined || PNPM_INTERNALS.has(first)) {
      return null;
    }
    const scope = first.startsWith("@") ? `${first}/${segments[1] ?? ""}` : first;
    const fileAt = first.startsWith("@") ? 2 : 1;
    if (segments.length <= fileAt) {
      return null;
    }
    return { name: scope, root: `${source.slice(0, at + NODE_MODULES.length)}${scope}` };
  }
  const workspace = WORKSPACE_PACKAGE.exec(source);
  if (workspace === null) {
    return null;
  }
  const name = `workspace:${workspace[1] ?? ""}`;
  return { name, root: source.slice(0, workspace[0].length - 1) };
}

export function duplicatePackages(sources: ReadonlyArray<string>): ReadonlyArray<DuplicatePackage> {
  const copies = new Map<string, Map<string, number>>();
  for (const source of sources) {
    const copy = copyOf(source);
    if (copy === null) {
      continue;
    }
    const roots = copies.get(copy.name) ?? new Map<string, number>();
    roots.set(copy.root, (roots.get(copy.root) ?? 0) + 1);
    copies.set(copy.name, roots);
  }
  return [...copies]
    .filter(([, roots]) => roots.size > 1)
    .map(([name, roots]) => ({
      name,
      roots: [...roots].map(([root, files]) => ({ root, files })),
    }))
    .sort((left, right) => left.name.localeCompare(right.name));
}

// Upstream's shared client code brings gt-i18n (@noble/hashes 2 next to curves' 1.8) and
// remark-gfm (escape-string-regexp 5 next to react-navigation's 4). Both are stateless helpers
// with no shared context, so exactly these pairs pass; a third copy or another package fails.
const PNPM_DIR = "/node_modules/.pnpm/";
export const KNOWN_DUPLICATE_COPIES: Readonly<Record<string, ReadonlyArray<string>>> = {
  "@noble/hashes": ["@noble+hashes@1.8.0", "@noble+hashes@2.4.0"],
  "escape-string-regexp": ["escape-string-regexp@4.0.0", "escape-string-regexp@5.0.0"],
  // 1.68.4: upstream's lockfile brings unist-util-visit 5.2.0 (visit-parents 6.1.0) for the shared
  // markdown code beside mdast-util-directive's 6.0.2. A stateless tree walker, like the pairs above.
  "unist-util-visit-parents": ["unist-util-visit-parents@6.0.2", "unist-util-visit-parents@6.1.0"],
};

// Sources must be real locations: Metro names expo/internal/async-require-module.js by the
// workspace symlink, not the pnpm copy it points at.
export function unexpectedDuplicates(
  sources: ReadonlyArray<string>,
): ReadonlyArray<DuplicatePackage> {
  return duplicatePackages(sources).filter((duplicate) => {
    const copies = duplicate.roots
      .map((entry) => entry.root.slice(entry.root.indexOf(PNPM_DIR) + PNPM_DIR.length))
      .map((root) => root.split("/")[0] ?? root)
      .toSorted();
    const known = KNOWN_DUPLICATE_COPIES[duplicate.name];
    return known === undefined || copies.join() !== known.join();
  });
}
