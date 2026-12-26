// @effect-diagnostics nodeBuiltinImport:off - Release tooling runs on the build machine.
// Everything that can change the native half of the APK (dex, libs, resources, manifest). A repack
// may reuse a base APK only when every one of these parts is equal. It is the prebuild fingerprint
// (nativeFingerprint.ts) plus what Gradle reads by itself on every build and a repack would miss:
// the certificate pin and the updater's settings baked into BuildConfig, the toolchain, the
// installed packages and the build scripts.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { fingerprintParts } from "./nativeFingerprint.ts";

/** A reason to build with Gradle instead. Never an error in the build itself. */
export class RepackRefused extends Error {}

export const refuse = (reason: string): never => {
  throw new RepackRefused(reason);
};

export type Env = Readonly<Record<string, string | undefined>>;

export interface KeyInput {
  readonly appDir: string;
  readonly repoRoot: string;
  readonly env: Env;
  readonly abi: string;
}

/** Read by modules/hbots-updater/android/build.gradle. Test builds only, so a repack refuses them. */
export const TEST_ONLY_ENV = [
  "HBOTS_UPDATE_TEST_PIN",
  "HBOTS_UPDATE_IDLE_MINUTES",
  "HBOTS_UPDATE_TAP_FALLBACK",
];
/** Say which key signs. The signer is checked on the finished APK instead. */
export const SIGNING_ENV = [
  "HBOTS_KEYSTORE_PATH",
  "HBOTS_KEYSTORE_TYPE",
  "HBOTS_KEYSTORE_PASSWORD",
  "HBOTS_KEY_ALIAS",
  "HBOTS_KEY_PASSWORD",
];
/** Gradle and the JVM take options from these. */
const TOOL_ENV = ["GRADLE_OPTS", "JAVA_OPTS", "JAVA_TOOL_OPTIONS", "GRADLE_USER_HOME"];

const BUILD_SCRIPTS = [
  "scripts/build-android.sh",
  "scripts/android-build.sh",
  "scripts/android-prepare.sh",
  "scripts/firebase-env.sh",
  "scripts/check-apk.sh",
  "scripts/repack-android.sh",
  "scripts/repackKey.ts",
  "scripts/repackApk.ts",
  "scripts/apkZip.ts",
];

const sha256 = (data: string | Buffer): string =>
  NodeCrypto.createHash("sha256").update(data).digest("hex");

const fileHash = (path: string): string =>
  NodeFS.existsSync(path) ? sha256(NodeFS.readFileSync(path)) : "absent";

const childDirs = (path: string): Array<string> =>
  NodeFS.existsSync(path) ? NodeFS.readdirSync(path).toSorted() : [];

/**
 * Real folder of every package the app can reach through node_modules, relative to the repo.
 * pnpm's folder names carry the version, the peers and the patch, so this shows a node_modules
 * that is not what the lockfile says.
 */
export function installedPackages(appDir: string, repoRoot: string): Array<string> {
  const seen = new Set<string>();
  const queue = [NodeFS.realpathSync(appDir)];
  for (let path = queue.pop(); path !== undefined; path = queue.pop()) {
    if (seen.has(path)) continue;
    seen.add(path);
    const store = /^(.*\/\.pnpm\/[^/]+\/node_modules)\//u.exec(path)?.[1];
    for (const dir of [NodePath.join(path, "node_modules"), store]) {
      if (dir === undefined || !NodeFS.existsSync(dir)) continue;
      for (const name of NodeFS.readdirSync(dir)) {
        if (name.startsWith(".")) continue;
        const links = name.startsWith("@")
          ? NodeFS.readdirSync(NodePath.join(dir, name)).map((child) =>
              NodePath.join(dir, name, child),
            )
          : [NodePath.join(dir, name)];
        for (const link of links) {
          if (!NodeFS.existsSync(link)) refuse(`node_modules has a broken link: ${link}`);
          queue.push(NodeFS.realpathSync(link));
        }
      }
    }
  }
  const root = NodeFS.realpathSync(repoRoot);
  return [...seen].map((path) => NodePath.relative(root, path)).toSorted();
}

const NATIVE_MARKS = ["android", "expo-module.config.json", "react-native.config.js"];

/** Native code in a place the key does not hash. Refused, not guessed at. */
function refuseUnhashedNative(appDir: string, repoRoot: string, packages: ReadonlyArray<string>) {
  const app = NodePath.relative(NodeFS.realpathSync(repoRoot), NodeFS.realpathSync(appDir));
  for (const rel of packages) {
    if (rel.includes("node_modules/") || rel === app) continue;
    for (const mark of NATIVE_MARKS)
      if (NodeFS.existsSync(NodePath.join(repoRoot, rel, mark)))
        refuse(`workspace package ${rel} has native code (${mark})`);
  }
  const modules = NodePath.join(appDir, "modules");
  const owners = [appDir, ...childDirs(modules).map((name) => NodePath.join(modules, name))];
  for (const owner of owners) {
    const path = NodePath.join(owner, "package.json");
    if (!NodeFS.existsSync(path)) continue;
    const json = JSON.parse(NodeFS.readFileSync(path, "utf8")) as Record<string, unknown>;
    // Codegen turns JS spec files into native code, and JS files are not in the key.
    if (json["codegenConfig"] !== undefined) refuse(`${path} has a codegenConfig`);
  }
}

/** [label, hash] of every native input, in a fixed order. Throws RepackRefused when one is odd. */
export function repackKeyParts(input: KeyInput): Array<[string, string]> {
  const { appDir, repoRoot, env, abi } = input;
  for (const name of TEST_ONLY_ENV)
    if ((env[name] ?? "").trim() !== "") refuse(`${name} is set (a test build)`);
  const parts = fingerprintParts({ appDir, repoRoot, env: { ...env } }).map(
    ([label = "", value = ""]): [string, string] => [label, value],
  );
  parts.push(["abi", abi]);

  const pin = NodePath.join(appDir, "release-cert.sha256");
  if (!/^[0-9a-f]{64}\s*$/u.test(NodeFS.existsSync(pin) ? NodeFS.readFileSync(pin, "utf8") : ""))
    refuse("release-cert.sha256 is missing or not one digest");
  parts.push(["app:release-cert.sha256", fileHash(pin)]);
  for (const rel of BUILD_SCRIPTS) parts.push([`app:${rel}`, fileHash(NodePath.join(appDir, rel))]);

  const packages = installedPackages(appDir, repoRoot);
  refuseUnhashedNative(appDir, repoRoot, packages);
  parts.push(["installed packages", sha256(packages.join("\n"))]);

  const need = (label: string, path: string) => {
    const hash = fileHash(path);
    if (hash === "absent") refuse(`${label} not found (${path})`);
    parts.push([label, hash]);
  };
  const sdk = env["ANDROID_HOME"] ?? "";
  if (sdk === "") refuse("ANDROID_HOME is not set");
  need("tool:jdk", NodePath.join(env["JAVA_HOME"] ?? "", "release"));
  // The Android Gradle plugin and Gradle versions: React Native's catalog and Expo's template.
  need(
    "tool:react-native catalog",
    NodePath.join(appDir, "node_modules/react-native/gradle/libs.versions.toml"),
  );
  need("tool:expo template", NodePath.join(appDir, "node_modules/expo/template.tgz"));
  for (const kind of ["build-tools", "ndk", "cmake", "platforms"]) {
    const versions = childDirs(NodePath.join(sdk, kind));
    if (versions.length === 0) refuse(`no ${kind} under ${sdk}`);
    for (const version of versions)
      parts.push([
        `tool:${kind}/${version}`,
        fileHash(NodePath.join(sdk, kind, version, "source.properties")),
      ]);
  }
  parts.push(["tool:node", process.version]);
  const gradleHome = env["GRADLE_USER_HOME"] ?? NodePath.join(env["HOME"] ?? "", ".gradle");
  parts.push(["tool:gradle.properties", fileHash(NodePath.join(gradleHome, "gradle.properties"))]);
  for (const name of ["init.gradle", "init.gradle.kts"])
    parts.push([`tool:${name}`, fileHash(NodePath.join(gradleHome, name))]);
  for (const name of childDirs(NodePath.join(gradleHome, "init.d")))
    parts.push([`tool:init.d/${name}`, fileHash(NodePath.join(gradleHome, "init.d", name))]);
  // Hashed, never written out: an environment value can hold anything.
  const passed = Object.keys(env).filter((name) => name.startsWith("ORG_GRADLE_PROJECT_"));
  for (const name of [...TOOL_ENV, ...passed.toSorted()])
    parts.push([`env:${name}`, sha256(env[name] ?? "")]);
  return parts;
}

export const repackKey = (parts: ReadonlyArray<readonly [string, string]>): string =>
  sha256(parts.map(([label, value]) => `${label}\0${value}\n`).join(""));

/** Labels whose value differs, or that only one side has. */
export function changedParts(
  before: ReadonlyArray<readonly [string, string]>,
  after: ReadonlyArray<readonly [string, string]>,
): Array<string> {
  const old = new Map(before);
  const now = new Map(after);
  return [...new Set([...old.keys(), ...now.keys()])].filter(
    (label) => old.get(label) !== now.get(label),
  );
}
