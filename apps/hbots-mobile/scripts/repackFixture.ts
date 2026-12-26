// @effect-diagnostics nodeBuiltinImport:off - Test support: a throwaway checkout on disk.
// A throwaway checkout for repack.test.ts. The build scripts in it are the real ones; Metro,
// hermesc, Gradle, zipalign and apksigner are stand-ins that work on small but real zips. Run as a
// program, this file is the stand-in Gradle.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import { type ApkEntry, writeZip } from "./apkZip.ts";
import { requireReleaseVersion } from "./versionCode.ts";

const sha256 = (data: string | Buffer): string =>
  NodeCrypto.createHash("sha256").update(data).digest("hex");

/** A minimal binary AndroidManifest.xml: one <manifest> element with the two version attributes. */
export function fakeManifest(
  name: string,
  code: number,
  extra: ReadonlyArray<string> = [],
): Buffer {
  const strings = ["versionCode", "versionName", "manifest", name, ...extra];
  const bodies = strings.map((text) => {
    const head = Buffer.alloc(2);
    head.writeUInt16LE(text.length);
    return Buffer.concat([head, Buffer.from(text, "utf16le"), Buffer.alloc(2)]);
  });
  const data = Buffer.concat(bodies);
  const padded = Buffer.concat([data, Buffer.alloc((4 - (data.length % 4)) % 4)]);
  const pool = Buffer.alloc(28 + strings.length * 4);
  pool.writeUInt16LE(1, 0);
  pool.writeUInt16LE(28, 2);
  pool.writeUInt32LE(pool.length + padded.length, 4);
  pool.writeUInt32LE(strings.length, 8);
  pool.writeUInt32LE(pool.length, 20);
  let offset = 0;
  bodies.forEach((body, index) => {
    pool.writeUInt32LE(offset, 28 + index * 4);
    offset += body.length;
  });
  const ids = Buffer.alloc(16);
  ids.writeUInt16LE(0x0180, 0);
  ids.writeUInt16LE(8, 2);
  ids.writeUInt32LE(16, 4);
  ids.writeUInt32LE(0x0101021b, 8);
  ids.writeUInt32LE(0x0101021c, 12);
  const element = Buffer.alloc(36 + 40);
  element.writeUInt16LE(0x0102, 0);
  element.writeUInt16LE(16, 2);
  element.writeUInt32LE(element.length, 4);
  element.writeUInt32LE(0xffffffff, 16);
  element.writeUInt32LE(2, 20);
  element.writeUInt16LE(20, 24);
  element.writeUInt16LE(20, 26);
  element.writeUInt16LE(2, 28);
  const attribute = (at: number, nameIndex: number, raw: number, type: number, value: number) => {
    element.writeUInt32LE(0xffffffff, at);
    element.writeUInt32LE(nameIndex, at + 4);
    element.writeUInt32LE(raw, at + 8);
    element.writeUInt16LE(8, at + 12);
    element.writeUInt8(type, at + 15);
    element.writeUInt32LE(value, at + 16);
  };
  attribute(36, 0, 0xffffffff, 0x10, code);
  attribute(56, 1, 3, 3, 3);
  const file = Buffer.alloc(8);
  file.writeUInt16LE(3, 0);
  file.writeUInt16LE(8, 2);
  const all = Buffer.concat([file, pool, padded, ids, element]);
  all.writeUInt32LE(all.length, 4);
  return all;
}

export function fakeEntry(name: string, raw: Buffer | string, method = 8): ApkEntry {
  const content = Buffer.from(raw);
  return {
    name,
    method,
    time: 0x02210821,
    crc: NodeZlib.crc32(content),
    rawSize: content.length,
    data: method === 0 ? content : NodeZlib.deflateRawSync(content),
  };
}

// The stand-in dex carries what BuildConfig does: a checksum header, the version name and code.
function fakeDex(native: string, version: string): Buffer {
  const { code } = requireReleaseVersion(version, "version");
  const body = Buffer.concat([
    Buffer.from(`${native}|VERSION_NAME=${version}|VERSION_CODE=`),
    Buffer.from([code & 0xff, (code >> 8) & 0xff, (code >> 16) & 0xff]),
  ]);
  const digest = NodeCrypto.createHash("sha1").update(body).digest();
  return Buffer.concat([Buffer.from("dex\n035\0"), Buffer.alloc(4, digest[0]), digest, body]);
}

function fakeProfile(dexCrc: number): Buffer {
  const crc = Buffer.alloc(4);
  crc.writeUInt32LE(dexCrc);
  const plain = Buffer.concat([Buffer.from("classes.dex"), crc, Buffer.from("rules")]);
  const packed = NodeZlib.deflateSync(plain);
  const head = Buffer.from("pro\u0000010\u0000\u0001\0\0\0\0\0\0\0\0", "latin1");
  head.writeUInt32LE(plain.length, 9);
  head.writeUInt32LE(packed.length, 13);
  return Buffer.concat([head, packed]);
}

/** The stand-in Gradle: `node repackFixture.ts <app dir>`, called by android/gradlew. */
function gradle(app: string): void {
  const env = process.env;
  const out = NodePath.join(app, "android/app/build");
  const read = (rel: string) => NodeFS.readFileSync(NodePath.join(app, rel), "utf8");
  const version = read("../../scripts/personal/app-version.txt").trim();
  const work = NodePath.join(out, "generated");
  const res = NodePath.join(work, "res/react/release");
  const maps = NodePath.join(work, "sourcemaps/react/release");
  NodeFS.mkdirSync(res, { recursive: true });
  NodeFS.mkdirSync(maps, { recursive: true });
  const node = (args: ReadonlyArray<string>) =>
    NodeChildProcess.execFileSync(process.execPath, args, { cwd: app, stdio: "ignore" });
  const js = NodePath.join(work, "index.android.bundle");
  node([
    NodePath.join(app, "node_modules/@expo/cli/index.js"),
    "export:embed",
    "--reset-cache",
    "--bundle-output",
    js,
    "--assets-dest",
    res,
    "--sourcemap-output",
    NodePath.join(maps, "index.android.bundle.map"),
  ]);
  NodeChildProcess.execFileSync(
    NodePath.join(app, "node_modules/hermes-compiler/hermesc/linux64-bin/hermesc"),
    ["-w", "-emit-binary", "-max-diagnostic-width=80", "-out", `${js}.hbc`, js],
    { env: { ...env, FAKE_HERMESC: "" } },
  );
  node([NodePath.join(app, "node_modules/expo-constants/scripts/getAppConfig.js"), app, work]);
  // A native source, the pin and an updater setting end up in the dex, as in the real app.
  const native = sha256(
    [
      read("modules/hbots-x/android/X.kt"),
      read("release-cert.sha256"),
      env["HBOTS_UPDATE_IDLE_MINUTES"],
    ].join("|"),
  );
  if (env["FAKE_GRADLE_TOUCHES"] === "1")
    NodeFS.appendFileSync(NodePath.join(app, "modules/hbots-x/android/X.kt"), "// edited\n");
  const dex = fakeEntry("classes.dex", fakeDex(native, version), 0);
  const { code } = requireReleaseVersion(version, "version");
  const apk = writeZip([
    dex,
    fakeEntry("assets/dexopt/baseline.prof", fakeProfile(dex.crc), 0),
    fakeEntry("lib/arm64-v8a/libapp.so", `${env["FAKE_DRIFT"] ?? ""}${native.repeat(4)}`),
    fakeEntry("res/a.png", JSON.stringify(NodeFS.readdirSync(res, { recursive: true })), 0),
    fakeEntry("assets/index.android.bundle", NodeFS.readFileSync(`${js}.hbc`)),
    fakeEntry("assets/app.config", NodeFS.readFileSync(NodePath.join(work, "app.config"))),
    fakeEntry(
      "META-INF/version-control-info.textproto",
      env["FAKE_VCS"] ?? "generate_error_reason: NO_SUPPORTED_VCS_FOUND\n",
    ),
    fakeEntry("AndroidManifest.xml", fakeManifest(version, code)),
  ]);
  const target = NodePath.join(out, "outputs/apk/release/app-release.apk");
  NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
  NodeFS.writeFileSync(target, apk);
  NodeFS.appendFileSync(
    env["FAKE_SIGNERS"] ?? "",
    `${sha256(apk)} ${sha256(NodeFS.readFileSync(env["HBOTS_KEYSTORE_PATH"] ?? ""))}\n`,
  );
  NodeFS.appendFileSync(env["FAKE_LOG"] ?? "", "gradle\n");
}

const CLI = `
const fs = require("node:fs"), path = require("node:path");
const args = process.argv.slice(2);
const opt = (name) => args[args.indexOf(name) + 1];
if (process.env.FAKE_METRO === "fail") { console.error("SyntaxError: planted"); process.exit(1); }
const app = process.cwd();
let js = fs.readFileSync(path.join(app, "src/App.js"), "utf8");
// A kept Metro cache that answers with an old module.
if (!args.includes("--reset-cache") && process.env.FAKE_METRO === "stale") js = "old " + js;
fs.writeFileSync(opt("--bundle-output"), js);
const images = path.join(app, "src/images");
const res = path.join(opt("--assets-dest"), "drawable-mdpi");
fs.mkdirSync(res, { recursive: true });
for (const name of fs.readdirSync(images)) fs.copyFileSync(path.join(images, name), path.join(res, name));
const sources = ["/apps/hbots-mobile/src/App.js", "/node_modules/a/index.js"];
if (process.env.FAKE_METRO === "duplicates" && opt("--bundle-output").includes("/hbots-repack.")) sources.push("/apps/x/node_modules/a/index.js");
fs.writeFileSync(opt("--sourcemap-output"), JSON.stringify({ sources }));
`;
const HERMESC = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const out = args[args.indexOf("-out") + 1], input = args[args.indexOf("-out") + 2];
const mode = process.env.FAKE_HERMESC || "";
if (mode === "fail") { console.error("hermesc: planted"); process.exit(3); }
const head = Buffer.alloc(128);
if (mode !== "plain") { head.writeBigUInt64LE(0x1f1903c103bc1fc6n); head.writeUInt32LE(mode === "version" ? 99 : 98, 8); }
fs.writeFileSync(out, Buffer.concat([head, fs.readFileSync(input)]));
fs.writeFileSync(out + ".map", "{}");
`;
const APP_CONFIG = `
const fs = require("node:fs"), path = require("node:path");
const [app, out] = process.argv.slice(2);
const version = fs.readFileSync(path.join(app, "../../scripts/personal/app-version.txt"), "utf8").trim();
const [a, b, c] = version.split(".").map(Number);
fs.writeFileSync(path.join(out, "app.config"), JSON.stringify({
  name: process.env.FAKE_CONFIG_NAME || "hbots", version, android: { versionCode: a * 1000000 + b * 1000 + c } }));
`;
const APKSIGNER = `#!/usr/bin/env bash
set -euo pipefail
hash() { sha256sum "$1" | cut -d' ' -f1; }
if [[ $1 == sign ]]; then
  [[ \${FAKE_SIGN:-} != fail ]] || { echo 'apksigner: planted' >&2; exit 1; }
  in=\${!#}
  while (($#)); do case $1 in --out) out=$2; shift 2;; --ks) ks=$2; shift 2;; *) shift;; esac; done
  cp "$in" "$out"; echo "$(hash "$out") $(hash "$ks")" >> "$FAKE_SIGNERS"
else
  n=0
  while read -r file digest; do
    if [[ $file == "$(hash "\${!#}")" ]]; then n=$((n + 1)); echo "Signer #$n certificate SHA-256 digest: $digest"; fi
  done < <(sort -u "$FAKE_SIGNERS")
  ((n > 0)) || { echo 'DOES NOT VERIFY' >&2; exit 1; }
fi
`;
const ZIPALIGN = `#!/usr/bin/env bash
set -euo pipefail
[[ \${FAKE_ALIGN:-} != fail ]] || exit 1
[[ $1 == -c ]] || cp "$5" "$6"
`;
const NPX = `#!/usr/bin/env bash
set -euo pipefail
echo prebuild >> "$FAKE_LOG"
mkdir -p android/app
printf 'versionCode 1\\nversionName "0.0.1"\\n' > android/app/build.gradle
printf '#!/usr/bin/env bash\\nexec node --no-warnings "$FAKE_GRADLE" "$(dirname "$PWD")"\\n' > android/gradlew
chmod +x android/gradlew
`;
// verify-apk.mjs needs apkanalyzer; this one checks the version, and fails on request.
const VERIFY_APK = `
import * as fs from "node:fs";
import { contentOf, manifestVersion, readZip } from "./apkZip.ts";
const entries = readZip(fs.readFileSync(process.argv[2]));
const { name } = manifestVersion(contentOf(entries.find((e) => e.name === "AndroidManifest.xml")));
const want = fs.readFileSync(new URL("../../../scripts/personal/app-version.txt", import.meta.url), "utf8").trim();
const repacked = fs.readFileSync(process.env.FAKE_LOG, "utf8").trimEnd().split("\\n").at(-1) === "start";
if (name !== want || (process.env.FAKE_VERIFY === "fail" && repacked)) { console.log("FAIL planted"); process.exit(1); }
`;

const REAL_SCRIPTS = [
  "android-build.sh",
  "android-prepare.sh",
  "apkZip.ts",
  "build-android.sh",
  "bundleDuplicates.ts",
  "check-apk.sh",
  "check-bundle-duplicates.ts",
  "check-repack-drift.sh",
  "firebase-env.sh",
  "nativeFingerprint.ts",
  "repack-android.sh",
  "repackApk.ts",
  "repackKey.ts",
  "versionCode.ts",
];

export interface Build {
  readonly code: number;
  readonly out: string;
  /** What ran, in order: "prebuild", "gradle". Empty when the APK was repacked. */
  readonly ran: ReadonlyArray<string>;
}

/** A new checkout, or a copy of another one with its kept base and built android/ folder. */
export function fakeCheckout(from?: { readonly root: string }) {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "hbots-repack-test-"));
  if (from !== undefined) NodeFS.cpSync(from.root, root, { recursive: true });
  const app = NodePath.join(root, "repo/apps/hbots-mobile");
  const write = (rel: string, text: string | Buffer, mode = 0o600) => {
    const path = NodePath.join(root, rel);
    NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
    NodeFS.writeFileSync(path, text, { mode });
    NodeFS.chmodSync(path, mode);
  };
  const inApp = (rel: string, text: string, mode?: number) =>
    write(`repo/apps/hbots-mobile/${rel}`, text, mode);
  const fill = () => {
    for (const name of REAL_SCRIPTS)
      inApp(
        `scripts/${name}`,
        NodeFS.readFileSync(NodePath.join(import.meta.dirname, name), "utf8"),
      );
    inApp("scripts/verify-apk.mjs", VERIFY_APK);
    inApp("app.config.ts", "export default {};\n");
    inApp("package.json", '{"name":"@hbots/mobile","version":"1.0.1"}');
    inApp("src/App.js", "first");
    inApp("src/images/back.png", "png");
    inApp("modules/hbots-x/android/X.kt", "class X");
    inApp("modules/hbots-x/package.json", '{"name":"hbots-x"}');
    const pkg = (name: string, files: Record<string, string>) => {
      inApp(
        `node_modules/${name}/package.json`,
        `{"name":"${name}","version":"1.0.0","main":"index.js"}`,
      );
      for (const [rel, text] of Object.entries(files))
        inApp(`node_modules/${name}/${rel}`, text, 0o700);
    };
    pkg("expo", {
      "template.tgz": "gradle 9.3.1",
      "scripts/resolveAppEntry.js": 'console.log(process.argv[1] + "/index.ts");',
    });
    pkg("@expo/cli", { "index.js": CLI });
    pkg("react-native", {
      "gradle/libs.versions.toml": 'agp = "8.12.0"',
      "scripts/compose-source-maps.js":
        'const fs = require("node:fs"); const a = process.argv; fs.copyFileSync(a[2], a[5]);',
    });
    pkg("hermes-compiler", { "hermesc/linux64-bin/hermesc": HERMESC });
    pkg("expo-constants", { "scripts/getAppConfig.js": APP_CONFIG });
    write("repo/pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
    write("repo/scripts/personal/app-version.txt", "1.0.1\n");
    write("sdk/build-tools/36.0.0/source.properties", "Pkg.Revision=36.0.0");
    write("sdk/build-tools/36.0.0/apksigner", APKSIGNER, 0o700);
    write("sdk/build-tools/36.0.0/zipalign", ZIPALIGN, 0o700);
    write("sdk/ndk/27/source.properties", "Pkg.Revision = 27");
    write("sdk/cmake/3.22/source.properties", "Pkg.Revision = 3.22");
    write("sdk/platforms/android-36/source.properties", "Pkg.Revision=1");
    write("jdk/release", 'JAVA_VERSION="21.0.1"');
    write("jdk/bin/java", "#!/usr/bin/env bash\n", 0o700);
    write("bin/npx", NPX, 0o700);
    write("key/release.jks", "our key");
    write("key/signing.properties", "storePassword=a\nkeyPassword=b\n");
    write("signers", "");
    write("log", "");
    inApp("release-cert.sha256", `${sha256("our key")}\n`);
  };
  if (from === undefined) fill();
  const path = (rel: string) => NodePath.join(root, rel);
  const apk = NodePath.join(app, "android/app/build/outputs/apk/release/app-release.apk");
  const build = async (
    extra: Record<string, string> = {},
    script = "build-android.sh",
  ): Promise<Build> => {
    NodeFS.writeFileSync(path("log"), "start\n");
    const env: Record<string, string> = {
      PATH: `${path("bin")}:${NodePath.dirname(process.execPath)}:${process.env["PATH"] ?? ""}`,
      HOME: path("home"),
      TMPDIR: root,
      ANDROID_HOME: path("sdk"),
      JAVA_HOME: path("jdk"),
      HBOTS_KEYSTORE_PATH: path("key/release.jks"),
      HBOTS_SIGNING_PROPERTIES: path("key/signing.properties"),
      HBOTS_REPACK: "auto",
      HBOTS_REPACK_STORE: path("store"),
      HBOTS_ANDROID_ALT: "off",
      NODE_NO_WARNINGS: "1",
      FAKE_SIGNERS: path("signers"),
      FAKE_LOG: path("log"),
      FAKE_GRADLE: import.meta.filename,
      ...extra,
    };
    const { promise, resolve } = Promise.withResolvers<Build>();
    NodeChildProcess.execFile(
      "bash",
      [NodePath.join(app, "scripts", script)],
      { cwd: app, env: env as NodeJS.ProcessEnv, encoding: "utf8" },
      (error, stdout, stderr) =>
        resolve({
          code: error === null ? 0 : Number(error.code ?? 1),
          out: `${stdout}\n${stderr}`,
          ran: NodeFS.readFileSync(path("log"), "utf8").trim().split("\n").slice(1),
        }),
    );
    return promise;
  };
  return {
    root,
    app,
    apk,
    path,
    write,
    inApp,
    build,
    setVersion: (version: string) => write("repo/scripts/personal/app-version.txt", `${version}\n`),
    /** Every file of the kept base, for damaging it. */
    baseFile: (name: string) => {
      const [dir = ""] = NodeFS.readdirSync(path("store")).filter((entry) =>
        entry.startsWith("base-"),
      );
      return NodePath.join(path("store"), dir, name);
    },
    remove: () => NodeFS.rmSync(root, { recursive: true, force: true }),
  };
}

export type FakeCheckout = ReturnType<typeof fakeCheckout>;

const isMain =
  process.argv[1] && NodePath.resolve(process.argv[1]) === NodePath.resolve(import.meta.filename);
if (isMain) gradle(process.argv[2] ?? "");
