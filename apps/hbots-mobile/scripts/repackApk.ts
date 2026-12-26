// @effect-diagnostics nodeBuiltinImport:off - Release tooling runs on the build machine.
// New JS into the APK of an earlier Gradle build with the same native inputs (repackKey.ts).
// Exactly three entries change: the Hermes bundle, assets/app.config and the manifest version.
// Every reason not to is a RepackRefused: the CLI prints it and exits 10, and the caller builds
// with Gradle (android-build.sh). repack-android.sh runs Metro, hermesc, zipalign and apksigner.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as NodeZlib from "node:zlib";

import {
  type ApkEntry,
  contentOf,
  entrySha256,
  manifestVersion,
  readZip,
  setManifestVersion,
  withContent,
  writeZip,
} from "./apkZip.ts";
import {
  changedParts,
  type KeyInput,
  refuse,
  repackKey,
  repackKeyParts,
  RepackRefused,
} from "./repackKey.ts";
import { requireReleaseVersion } from "./versionCode.ts";

const BUNDLE = "assets/index.android.bundle";
const APP_CONFIG = "assets/app.config";
const MANIFEST = "AndroidManifest.xml";
const REPLACED = [BUNDLE, APP_CONFIG, MANIFEST];
const SCHEMA = 1;
const KEEP_BASES = 3;

const sha256 = (data: string | Buffer): string =>
  NodeCrypto.createHash("sha256").update(data).digest("hex");

export type AssetSet = Readonly<Record<string, string>>;

export interface BaseRecord {
  readonly schema: number;
  readonly key: string;
  readonly parts: Array<[string, string]>;
  readonly apkSha256: string;
  readonly signer: string;
  readonly version: string;
  /** What Metro wrote for the resources: res/ is copied from the base, so this may not change. */
  readonly assets: AssetSet;
  readonly createdAt: string;
}

/** Relative path to hash of every file Metro wrote with --assets-dest. */
export function assetSet(dir: string): AssetSet {
  if (!NodeFS.existsSync(dir)) refuse(`no Metro assets folder at ${dir}`);
  const files = NodeFS.readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => NodePath.join(entry.parentPath, entry.name))
    .toSorted();
  if (files.length === 0) refuse(`Metro wrote no assets to ${dir}`);
  return Object.fromEntries(
    files.map((path) => [NodePath.relative(dir, path), sha256(NodeFS.readFileSync(path))]),
  );
}

const baseDir = (store: string, key: string): string =>
  NodePath.join(store, `base-${key.slice(0, 16)}`);

function readRecord(dir: string): BaseRecord | null {
  try {
    const record = JSON.parse(NodeFS.readFileSync(NodePath.join(dir, "base.json"), "utf8"));
    return record.schema === SCHEMA ? (record as BaseRecord) : null;
  } catch {
    return null;
  }
}

/** Newest first. */
function records(store: string) {
  if (!NodeFS.existsSync(store)) return [];
  return NodeFS.readdirSync(store)
    .filter((name) => name.startsWith("base-"))
    .map((name) => ({
      dir: NodePath.join(store, name),
      record: readRecord(NodePath.join(store, name)),
    }))
    .toSorted((left, right) =>
      (right.record?.createdAt ?? "").localeCompare(left.record?.createdAt ?? ""),
    );
}

export interface RecordInput {
  readonly store: string;
  /** Key taken before Gradle started: the inputs may not have moved while it ran. */
  readonly keyBefore: string;
  readonly parts: Array<[string, string]>;
  readonly apk: string;
  readonly signer: string;
  readonly assetsDir: string;
  readonly now: string;
}

/** Keep a finished, checked Gradle build as the base for later repacks. */
export function recordBase(input: RecordInput): string {
  const key = repackKey(input.parts);
  if (key !== input.keyBefore) refuse("the native inputs changed while Gradle ran");
  if (!/^[0-9a-f]{64}$/u.test(input.signer)) refuse("no signer digest for the base APK");
  const apk = NodeFS.readFileSync(input.apk);
  const entries = readZip(apk);
  const vcs = entries.find((entry) => entry.name === "META-INF/version-control-info.textproto");
  if (vcs !== undefined && contentOf(vcs).includes("revision"))
    refuse("the APK names its git commit, which a repack would get wrong");
  const manifest = entries.find((entry) => entry.name === MANIFEST);
  if (manifest === undefined) return refuse("the APK has no manifest");
  const record: BaseRecord = {
    schema: SCHEMA,
    key,
    parts: input.parts,
    apkSha256: sha256(apk),
    signer: input.signer,
    version: manifestVersion(contentOf(manifest)).name,
    assets: assetSet(input.assetsDir),
    createdAt: input.now,
  };
  const dir = baseDir(input.store, key);
  NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // The APK first, the record last: a record always names a complete APK, by its hash.
  NodeFS.writeFileSync(NodePath.join(dir, "base.apk.new"), apk);
  NodeFS.renameSync(NodePath.join(dir, "base.apk.new"), NodePath.join(dir, "base.apk"));
  NodeFS.writeFileSync(NodePath.join(dir, "base.json.new"), `${JSON.stringify(record, null, 1)}\n`);
  NodeFS.renameSync(NodePath.join(dir, "base.json.new"), NodePath.join(dir, "base.json"));
  for (const old of records(input.store).slice(KEEP_BASES)) {
    for (const name of ["base.json", "base.apk", "base.json.new", "base.apk.new"])
      NodeFS.rmSync(NodePath.join(old.dir, name), { force: true });
    if (NodeFS.readdirSync(old.dir).length === 0) NodeFS.rmdirSync(old.dir);
  }
  return dir;
}

export interface FoundBase {
  readonly path: string;
  readonly record: BaseRecord;
  readonly entries: Array<ApkEntry>;
}

export interface FindInput {
  readonly store: string;
  readonly parts: Array<[string, string]>;
  /** Digest the base must be signed with, and how to read an APK's signers. */
  readonly signer: string;
  readonly signersOf: (apk: string) => ReadonlyArray<string>;
}

/** The base for exactly these native inputs, complete and signed by our key, or a refusal. */
export function findBase(input: FindInput): FoundBase {
  const key = repackKey(input.parts);
  const dir = baseDir(input.store, key);
  const record = readRecord(dir);
  if (record === null) {
    const newest = records(input.store).find((candidate) => candidate.record !== null);
    if (newest?.record == null) return refuse("no base APK yet");
    const changed = changedParts(newest.record.parts, input.parts);
    return refuse(
      `native inputs changed since base ${newest.record.version}: ${changed.slice(0, 6).join(", ")}${changed.length > 6 ? ` and ${String(changed.length - 6)} more` : ""}`,
    );
  }
  if (record.key !== key || repackKey(record.parts) !== key)
    refuse("the base record is for other inputs");
  const path = NodePath.join(dir, "base.apk");
  if (!NodeFS.existsSync(path)) refuse("the base APK is missing");
  const apk = NodeFS.readFileSync(path);
  if (sha256(apk) !== record.apkSha256) refuse("the base APK does not match its recorded hash");
  if (record.signer !== input.signer) refuse("the base APK was signed by another key");
  const signers = input.signersOf(path);
  if (signers.length !== 1 || signers[0] !== input.signer)
    refuse(`the base APK's signer is not the expected one (${signers.join(", ") || "none"})`);
  const entries = readZip(apk);
  for (const entry of entries) contentOf(entry);
  return { path, record, entries };
}

function find(entries: ReadonlyArray<ApkEntry>, name: string): ApkEntry {
  return entries.find((entry) => entry.name === name) ?? refuse(`the APK has no ${name}`);
}

/** Hermes bytecode: an 8 byte magic, then the bytecode version the engine in the APK must know. */
function bytecodeVersion(bundle: Buffer, what: string): number {
  if (bundle.length < 128 || bundle.readBigUInt64LE(0) !== 0x1f1903c103bc1fc6n)
    refuse(`${what} is not Hermes bytecode`);
  return bundle.readUInt32LE(8);
}

/** app.config without the two version fields. Anything else that differs is a native change. */
function unversioned(raw: Buffer): unknown {
  const config = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
  const android = { ...(config["android"] as Record<string, unknown> | undefined) };
  delete android["versionCode"];
  const { version: _version, ...rest } = config;
  return { ...rest, android };
}

export interface PackInput {
  readonly base: FoundBase;
  readonly bundle: Buffer;
  readonly appConfig: Buffer;
  readonly assets: AssetSet;
  readonly version: string;
}

/** The new APK, unaligned and unsigned. */
export function packApk({ base, bundle, appConfig, assets, version }: PackInput): Buffer {
  const changed = changedParts(Object.entries(base.record.assets), Object.entries(assets));
  if (changed.length > 0)
    refuse(
      `Metro's images differ from the base (res/ is compiled by Gradle): ${changed.slice(0, 4).join(", ")}`,
    );
  const oldBundle = contentOf(find(base.entries, BUNDLE));
  if (bytecodeVersion(bundle, "the new bundle") !== bytecodeVersion(oldBundle, "the base bundle"))
    refuse("the Hermes bytecode version differs from the base");
  const oldConfig = contentOf(find(base.entries, APP_CONFIG));
  if (!NodeUtil.isDeepStrictEqual(unversioned(oldConfig), unversioned(appConfig)))
    refuse("app.config differs from the base in more than the version");
  const release = requireReleaseVersion(version, "app-version.txt");
  const manifest = contentOf(find(base.entries, MANIFEST));
  if (release.code < manifestVersion(manifest).code)
    refuse(`version ${version} is older than the base ${base.record.version}`);
  const content: Record<string, Buffer> = {
    [BUNDLE]: bundle,
    [APP_CONFIG]: appConfig,
    [MANIFEST]: setManifestVersion(manifest, release.name, release.code),
  };
  return writeZip(
    base.entries.map((entry) => {
      const raw = content[entry.name];
      return raw === undefined ? entry : withContent(entry, raw);
    }),
  );
}

/** The signed APK against its base: same entries in the same order, same bytes but for three. */
export function checkPacked(base: ReadonlyArray<ApkEntry>, packed: ReadonlyArray<ApkEntry>): void {
  if (packed.length !== base.length) refuse("the repacked APK has other entries than the base");
  base.forEach((before, index) => {
    const after = packed[index];
    if (after === undefined || after.name !== before.name || after.method !== before.method)
      return refuse(`the repacked APK differs from the base at ${before.name}`);
    if (REPLACED.includes(before.name)) contentOf(after);
    else if (after.crc !== before.crc || !after.data.equals(before.data))
      refuse(`${before.name} changed in the repack`);
  });
}

export interface Difference {
  readonly name: string;
  readonly what: string;
  /** Explained byte for byte by the version number BuildConfig carries. */
  readonly known: boolean;
}

const differingBytes = (left: Buffer, right: Buffer): Array<number> => {
  const out: Array<number> = [];
  for (let index = 0; index < left.length; index += 1)
    if (left[index] !== right[index]) out.push(index);
  return out;
};

const littleEndian = (value: number): Buffer => {
  const out = Buffer.alloc(4);
  out.writeUInt32LE(value);
  return out;
};

type Version = ReturnType<typeof manifestVersion>;

/** Same dex but for BuildConfig.VERSION_NAME, VERSION_CODE and the header's checksum and SHA-1. */
function onlyVersionInDex(left: Buffer, right: Buffer, leftV: Version, rightV: Version): boolean {
  if (left.length !== right.length || leftV.name.length !== rightV.name.length) return false;
  const matches = (buf: Buffer, at: number, want: Buffer) =>
    at >= 0 && buf.subarray(at, at + want.length).equals(want);
  // The code is stored in as few bytes as it needs, so compare the bytes both numbers use.
  const width = Math.max(1, Math.ceil(Math.max(leftV.code, rightV.code).toString(2).length / 8));
  const forms = [
    [Buffer.from(leftV.name), Buffer.from(rightV.name)],
    [littleEndian(leftV.code).subarray(0, width), littleEndian(rightV.code).subarray(0, width)],
  ] as const;
  return differingBytes(left, right).every((at) => {
    if (at >= 8 && at < 32) return true;
    return forms.some(([a, b]) => {
      for (let start = Math.max(0, at - a.length + 1); start <= at; start += 1)
        if (matches(left, start, a) && matches(right, start, b)) return true;
      return false;
    });
  });
}

/** baseline.prof holds the CRC of each dex: equal once each side's own CRCs are blanked. */
function onlyCrcInProfile(
  left: Buffer,
  right: Buffer,
  crcs: ReadonlyArray<readonly [number, number]>,
) {
  const magic = Buffer.from("pro\u0000010\u0000", "latin1");
  if (!left.subarray(0, 8).equals(magic) || !right.subarray(0, 8).equals(magic)) return false;
  const a = Buffer.from(NodeZlib.inflateSync(left.subarray(17)));
  const b = Buffer.from(NodeZlib.inflateSync(right.subarray(17)));
  if (left[8] !== right[8] || a.length !== b.length) return false;
  for (const [mine, theirs] of crcs) {
    const at = a.indexOf(littleEndian(mine));
    if (at < 0 || !b.subarray(at, at + 4).equals(littleEndian(theirs))) return false;
    a.fill(0, at, at + 4);
    b.fill(0, at, at + 4);
  }
  return a.equals(b);
}

/**
 * Drift check: a repacked APK against a full Gradle build of the same source and version.
 * baseVersion is the version of the base the repack came from (its dex still carries it).
 */
export function compareApks(
  gradle: Buffer,
  repacked: Buffer,
  baseVersion: string,
): Array<Difference> {
  const left = new Map(readZip(gradle).map((entry) => [entry.name, entry]));
  const right = new Map(readZip(repacked).map((entry) => [entry.name, entry]));
  const version = manifestVersion(contentOf(find([...left.values()], MANIFEST)));
  const base = requireReleaseVersion(baseVersion, "the base version");
  const out: Array<Difference> = [];
  const crcs: Array<readonly [number, number]> = [];
  const profiles: Array<string> = [];
  for (const name of new Set([...left.keys(), ...right.keys()])) {
    const a = left.get(name);
    const b = right.get(name);
    if (a === undefined || b === undefined) {
      out.push({
        name,
        what: `only in the ${a === undefined ? "repacked" : "Gradle"} APK`,
        known: false,
      });
    } else if (a.method !== b.method) {
      out.push({ name, what: "stored with another compression", known: false });
    } else if (entrySha256(a) !== entrySha256(b)) {
      if (name === "assets/dexopt/baseline.prof") profiles.push(name);
      else if (/^classes\d*\.dex$/u.test(name)) {
        const known = onlyVersionInDex(contentOf(a), contentOf(b), version, base);
        if (known) crcs.push([a.crc, b.crc]);
        out.push({ name, what: known ? "BuildConfig's version" : "code differs", known });
      } else out.push({ name, what: "content differs", known: false });
    }
  }
  for (const name of profiles) {
    const a = contentOf(find([...left.values()], name));
    const b = contentOf(find([...right.values()], name));
    const known = crcs.length > 0 && onlyCrcInProfile(a, b, crcs);
    out.push({ name, what: known ? "the CRC of those dex files" : "content differs", known });
  }
  return out;
}

export function signersOf(apk: string): Array<string> {
  const sdk = process.env["ANDROID_HOME"] ?? "";
  const tools = NodePath.join(sdk, "build-tools");
  const newest = NodeFS.readdirSync(tools)
    .toSorted((left, right) => left.localeCompare(right, "en", { numeric: true }))
    .at(-1);
  const out = NodeChildProcess.execFileSync(
    NodePath.join(tools, newest ?? "", "apksigner"),
    ["verify", "--print-certs", apk],
    { encoding: "utf8" },
  );
  return [...out.matchAll(/^Signer #\d+ certificate SHA-256 digest: (\S+)$/gmu)].map(
    (match) => match[1] ?? "",
  );
}

function main(argv: ReadonlyArray<string>): void {
  const appDir = NodePath.resolve(import.meta.dirname, "..");
  const repoRoot = NodePath.resolve(appDir, "../..");
  const { values, positionals } = NodeUtil.parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: Object.fromEntries(
      [
        "store",
        "signer",
        "key",
        "apk",
        "assets",
        "bundle",
        "app-config",
        "version",
        "out",
        "base-version",
      ].map((name) => [name, { type: "string" as const }]),
    ),
  });
  const opt = (name: string): string => {
    const value = values[name];
    if (typeof value !== "string" || value === "") throw new Error(`--${name} is needed`);
    return value;
  };
  const parts = () => {
    const input: KeyInput = { appDir, repoRoot, env: process.env, abi: "arm64-v8a" };
    return repackKeyParts(input);
  };
  const base = () =>
    findBase({ store: opt("store"), parts: parts(), signer: opt("signer"), signersOf });
  switch (positionals[0]) {
    case "key":
      console.log(repackKey(parts()));
      return;
    case "record":
      console.log(
        recordBase({
          store: opt("store"),
          keyBefore: opt("key"),
          parts: parts(),
          apk: opt("apk"),
          signer: opt("signer"),
          assetsDir: opt("assets"),
          now: new Date().toISOString(),
        }),
      );
      return;
    case "base": {
      const found = base();
      console.log(`${found.record.version} ${found.path}`);
      return;
    }
    case "pack":
      NodeFS.writeFileSync(
        opt("out"),
        packApk({
          base: base(),
          bundle: NodeFS.readFileSync(opt("bundle")),
          appConfig: NodeFS.readFileSync(opt("app-config")),
          assets: assetSet(opt("assets")),
          version: opt("version"),
        }),
      );
      return;
    case "check":
      checkPacked(base().entries, readZip(NodeFS.readFileSync(opt("apk"))));
      return;
    case "compare": {
      const [, gradle = "", repacked = ""] = positionals;
      const found = compareApks(
        NodeFS.readFileSync(gradle),
        NodeFS.readFileSync(repacked),
        opt("base-version"),
      );
      for (const { name, what, known } of found)
        console.log(`${known ? "known" : "DRIFT"} ${name}: ${what}`);
      const drift = found.filter((difference) => !difference.known).length;
      console.log(`${String(found.length)} entries differ, ${String(drift)} unexplained`);
      process.exitCode = drift === 0 ? 0 : 1;
      return;
    }
    default:
      console.error(
        "usage: repackApk.ts key|record|base|pack|check|compare (see repack-android.sh)",
      );
      process.exitCode = 2;
  }
}

if (
  process.argv[1] &&
  NodePath.resolve(process.argv[1]) === NodePath.resolve(import.meta.filename)
) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    if (!(error instanceof RepackRefused)) throw error;
    console.error(`repack refused: ${error.message}`);
    process.exitCode = 10;
  }
}
