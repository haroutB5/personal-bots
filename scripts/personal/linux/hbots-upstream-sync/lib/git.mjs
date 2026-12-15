import * as NodeChildProcess from "node:child_process";

const MAX = 512 * 1024 * 1024;

export function git(cwd, args, { allowFail = false, input, env } = {}) {
  const r = NodeChildProcess.spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: MAX,
    input,
    env: env ? { ...process.env, ...env } : process.env,
  });
  const out = {
    code: r.status ?? 1,
    stdout: (r.stdout ?? "").replace(/\s+$/, ""),
    stderr: (r.stderr ?? "").trim(),
  };
  if (out.code !== 0 && !allowFail) {
    throw new Error(
      `git ${args.join(" ")} failed (${out.code}): ${out.stderr || out.stdout}`.slice(0, 4000),
    );
  }
  return out;
}

export const gitText = (cwd, args) => git(cwd, args).stdout;
export const gitLines = (cwd, args) =>
  git(cwd, args)
    .stdout.split("\n")
    .filter((l) => l.length > 0);

export function revParse(cwd, ref) {
  const r = git(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { allowFail: true });
  return r.code === 0 ? r.stdout : null;
}

export function isAncestor(cwd, a, b) {
  return git(cwd, ["merge-base", "--is-ancestor", a, b], { allowFail: true }).code === 0;
}

/** Map of path -> text for every blob under `prefix` at `ref` that `keep(path)` accepts. */
export function readFilesAt(cwd, ref, prefix, keep = () => true) {
  const listing = git(cwd, ["ls-tree", "-r", "-z", "--full-tree", ref, "--", prefix], {
    allowFail: true,
  });
  if (listing.code !== 0) return new Map();
  const entries = (listing.stdout + "\0")
    .split("\0")
    .filter(Boolean)
    .map((line) => {
      const [meta, path] = line.split("\t");
      const [, type, oid] = meta.split(" ");
      return { type, oid, path };
    })
    .filter((e) => e.type === "blob" && keep(e.path));
  const files = new Map();
  if (entries.length === 0) return files;
  const r = NodeChildProcess.spawnSync("git", ["cat-file", "--batch"], {
    cwd,
    input: entries.map((e) => e.oid).join("\n") + "\n",
    maxBuffer: MAX,
  });
  if (r.status !== 0) throw new Error(`git cat-file --batch failed: ${r.stderr}`);
  const buf = r.stdout;
  let pos = 0;
  for (const e of entries) {
    const nl = buf.indexOf(10, pos);
    const header = buf.subarray(pos, nl).toString("utf8");
    const size = Number(header.split(" ")[2]);
    const start = nl + 1;
    files.set(e.path, buf.subarray(start, start + size).toString("utf8"));
    pos = start + size + 1;
  }
  return files;
}

export function showFile(cwd, ref, path) {
  const r = git(cwd, ["show", `${ref}:${path}`], { allowFail: true });
  return r.code === 0 ? r.stdout + "\n" : null;
}
