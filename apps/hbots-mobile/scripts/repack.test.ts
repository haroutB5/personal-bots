// @effect-diagnostics nodeBuiltinImport:off - Runs the build scripts on a throwaway checkout.
// Every guard of the repack: each case below changes one thing and must end in a normal Gradle
// build with the reason printed, never in a repacked APK. Needs bash and unzip, no Android tools.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { contentOf, manifestVersion, readZip, setManifestVersion, writeZip } from "./apkZip.ts";
import { checkPacked, compareApks } from "./repackApk.ts";
import {
  type Build,
  fakeCheckout,
  type FakeCheckout,
  fakeEntry,
  fakeManifest,
} from "./repackFixture.ts";
import { SIGNING_ENV, TEST_ONLY_ENV } from "./repackKey.ts";

const entriesOf = (apk: string) => readZip(NodeFS.readFileSync(apk));
const textOf = (apk: string, name: string): string => {
  const entry = entriesOf(apk).find((candidate) => candidate.name === name);
  return entry === undefined ? "" : contentOf(entry).toString("latin1");
};

describe("repack or Gradle", () => {
  let template: FakeCheckout;
  let first: Build;
  beforeAll(async () => {
    template = fakeCheckout();
    first = await template.build();
  });
  afterAll(() => template.remove());

  /** A copy of the checkout whose base is 1.0.1, now at 1.0.2 with other JS. */
  const nextRelease = async (test: (checkout: FakeCheckout) => Promise<void>): Promise<void> => {
    const checkout = fakeCheckout(template);
    try {
      checkout.setVersion("1.0.2");
      checkout.inApp("src/App.js", "second");
      await test(checkout);
    } finally {
      checkout.remove();
    }
  };

  it("builds with Gradle when there is no base, and keeps that APK as one", () => {
    expect(first.out).toContain("repack refused: no base APK yet");
    expect(first).toMatchObject({ code: 0, ran: ["prebuild", "gradle"] });
    expect(first.out).toContain("kept this APK as the base");
  });

  it("repacks a JS-only release: new JS and version, everything else from the base", () =>
    nextRelease(async (checkout) => {
      const base = entriesOf(checkout.apk);
      const built = await checkout.build();
      expect(built).toMatchObject({ code: 0, ran: [] });
      expect(built.out).toContain("repacked, no Gradle build");
      expect(built.out).toMatch(/^signer-sha256=/mu);
      expect(textOf(checkout.apk, "assets/index.android.bundle")).toContain("second");
      expect(textOf(checkout.apk, "assets/app.config")).toContain('"versionCode":1000002');
      const packed = entriesOf(checkout.apk);
      const manifest = packed.find((entry) => entry.name === "AndroidManifest.xml");
      expect(manifest && manifestVersion(contentOf(manifest))).toEqual({
        name: "1.0.2",
        code: 1000002,
      });
      expect(packed.map((entry) => entry.name)).toEqual(base.map((entry) => entry.name));
      const changed = packed.filter((entry, index) => entry.crc !== base[index]?.crc);
      expect(changed.map((entry) => entry.name)).toEqual([
        "assets/index.android.bundle",
        "assets/app.config",
        "AndroidManifest.xml",
      ]);
    }));

  it("differs from a Gradle build of the same source only in BuildConfig's version", () =>
    nextRelease(async (checkout) => {
      expect((await checkout.build()).ran).toEqual([]);
      const repacked = NodeFS.readFileSync(checkout.apk);
      expect((await checkout.build({ HBOTS_REPACK: "off" })).ran).toEqual(["gradle"]);
      const gradle = NodeFS.readFileSync(checkout.apk);
      expect(compareApks(gradle, repacked, "1.0.1")).toEqual([
        { name: "classes.dex", what: "BuildConfig's version", known: true },
        { name: "assets/dexopt/baseline.prof", what: "the CRC of those dex files", known: true },
      ]);
    }));

  type Change = (checkout: FakeCheckout) => void;
  interface Case {
    readonly name: string;
    readonly change?: Change;
    readonly env?: Record<string, string>;
    readonly says: string | RegExp;
    readonly ran?: ReadonlyArray<string>;
  }
  const append = (path: string): void => NodeFS.appendFileSync(path, " ");
  const native = ["prebuild", "gradle"];
  const editBase = (
    checkout: FakeCheckout,
    edit: (record: Record<string, unknown>) => void,
  ): void => {
    const path = checkout.baseFile("base.json");
    const record = JSON.parse(NodeFS.readFileSync(path, "utf8")) as Record<string, unknown>;
    edit(record);
    NodeFS.writeFileSync(path, JSON.stringify(record));
  };

  const cases: ReadonlyArray<Case> = [
    // Native inputs.
    {
      name: "a native source changed",
      change: (c) => append(c.path("repo/apps/hbots-mobile/modules/hbots-x/android/X.kt")),
      says: "module:hbots-x/android/X.kt",
      ran: native,
    },
    {
      name: "app.config.ts changed",
      change: (c) => append(c.path("repo/apps/hbots-mobile/app.config.ts")),
      says: "app:app.config.ts",
      ran: native,
    },
    {
      name: "a config plugin was added",
      change: (c) => c.inApp("plugins/withX.js", "x"),
      says: "app:plugins/withX.js",
      ran: native,
    },
    {
      name: "the lockfile changed",
      change: (c) => append(c.path("repo/pnpm-lock.yaml")),
      says: "root:pnpm-lock.yaml",
      ran: native,
    },
    {
      name: "a patch was added",
      change: (c) => c.write("repo/patches/x.patch", "x"),
      says: "root:patches/x.patch",
      ran: native,
    },
    {
      name: "Firebase was switched on",
      change: (c) => c.write("google.json", "{}"),
      env: { HBOTS_GOOGLE_SERVICES_JSON: "GOOGLE" },
      says: "env:HBOTS_GOOGLE_SERVICES_JSON",
      ran: native,
    },
    {
      name: "the installed packages are others",
      change: (c) => c.inApp("node_modules/extra/package.json", "{}"),
      says: "installed packages",
    },
    // What Gradle bakes in by itself.
    {
      name: "the certificate pin changed with the key",
      change: (c) => {
        c.write("key/release.jks", "another key");
        const digest = NodeChildProcess.execFileSync("sha256sum", [c.path("key/release.jks")], {
          encoding: "utf8",
        });
        c.inApp("release-cert.sha256", `${digest.split(" ")[0] ?? ""}\n`);
      },
      says: "app:release-cert.sha256",
    },
    ...TEST_ONLY_ENV.map((name) => ({
      name: `${name} is set`,
      env: { [name]: "1" },
      says: `${name} is set (a test build)`,
    })),
    {
      name: "a Gradle project property is passed",
      env: { ORG_GRADLE_PROJECT_x: "1" },
      says: "env:ORG_GRADLE_PROJECT_x",
    },
    { name: "Gradle options are passed", env: { GRADLE_OPTS: "-Dx=1" }, says: "env:GRADLE_OPTS" },
    {
      name: "the user's gradle.properties changed",
      change: (c) => c.write("home/.gradle/gradle.properties", "x=1"),
      says: "tool:gradle.properties",
    },
    {
      name: "an init script was added",
      change: (c) => c.write("home/.gradle/init.d/x.gradle", "x"),
      says: "tool:init.d/x.gradle",
    },
    // Toolchain.
    { name: "the JDK changed", change: (c) => append(c.path("jdk/release")), says: "tool:jdk" },
    {
      name: "the build tools changed",
      change: (c) => append(c.path("sdk/build-tools/36.0.0/source.properties")),
      says: "tool:build-tools/36.0.0",
    },
    {
      name: "the NDK changed",
      change: (c) => c.write("sdk/ndk/28/source.properties", "x"),
      says: "tool:ndk/28",
    },
    {
      name: "CMake changed",
      change: (c) => append(c.path("sdk/cmake/3.22/source.properties")),
      says: "tool:cmake/3.22",
    },
    {
      name: "the Android platform changed",
      change: (c) => append(c.path("sdk/platforms/android-36/source.properties")),
      says: "tool:platforms/android-36",
    },
    {
      name: "the Android Gradle plugin changed",
      change: (c) =>
        append(
          c.path("repo/apps/hbots-mobile/node_modules/react-native/gradle/libs.versions.toml"),
        ),
      says: "tool:react-native catalog",
    },
    {
      name: "Expo's Gradle template changed",
      change: (c) => append(c.path("repo/apps/hbots-mobile/node_modules/expo/template.tgz")),
      says: "tool:expo template",
    },
    {
      name: "a build script changed",
      change: (c) => append(c.path("repo/apps/hbots-mobile/scripts/android-prepare.sh")),
      says: "app:scripts/android-prepare.sh",
    },
    // Native code the key does not cover.
    {
      name: "a module has a codegen spec",
      change: (c) => c.inApp("modules/hbots-x/package.json", '{"codegenConfig":{}}'),
      says: "has a codegenConfig",
      ran: native,
    },
    // The base itself.
    {
      name: "the base APK is damaged",
      change: (c) => append(c.baseFile("base.apk")),
      says: "does not match its recorded hash",
    },
    {
      name: "the base APK is missing",
      change: (c) => NodeFS.rmSync(c.baseFile("base.apk")),
      says: "the base APK is missing",
    },
    {
      name: "the base record is unreadable",
      change: (c) => NodeFS.writeFileSync(c.baseFile("base.json"), "{"),
      says: "no base APK yet",
    },
    {
      name: "the base record is for other inputs",
      change: (c) => editBase(c, (record) => (record["key"] = "0".repeat(64))),
      says: "the base record is for other inputs",
    },
    {
      name: "the base record names another signer",
      change: (c) => editBase(c, (record) => (record["signer"] = "0".repeat(64))),
      says: "signed by another key",
    },
    {
      name: "the base APK has two signers",
      change: (c) =>
        NodeFS.appendFileSync(
          c.path("signers"),
          NodeFS.readFileSync(c.path("signers"), "utf8").replace(/ \S+/gu, ` ${"b".repeat(64)}`),
        ),
      says: "the base APK's signer is not the expected one",
      ran: ["gradle"],
    },
    // Metro and Hermes.
    {
      name: "an image was added",
      change: (c) => c.inApp("src/images/new.png", "new"),
      says: "Metro's images differ from the base",
    },
    {
      name: "an image changed",
      change: (c) => c.inApp("src/images/back.png", "other"),
      says: "Metro's images differ from the base",
    },
    {
      name: "Metro's kept cache is stale",
      env: { FAKE_METRO: "stale" },
      says: "Metro's kept cache gave another index.android.bundle",
    },
    {
      name: "a package is in the bundle twice",
      env: { FAKE_METRO: "duplicates" },
      says: "the repacked APK failed a check",
    },
    { name: "hermesc breaks", env: { FAKE_HERMESC: "fail" }, says: "the repack failed (exit 3)" },
    {
      name: "the Hermes bytecode version is another",
      env: { FAKE_HERMESC: "version" },
      says: "the Hermes bytecode version differs",
    },
    {
      name: "the bundle is plain JS",
      env: { FAKE_HERMESC: "plain" },
      says: "the new bundle is not Hermes bytecode",
    },
    // The result.
    {
      name: "app.config differs in more than the version",
      env: { FAKE_CONFIG_NAME: "other" },
      says: "app.config differs from the base in more than the version",
    },
    {
      name: "the version is older than the base",
      change: (c) => c.setVersion("1.0.0"),
      says: "version 1.0.0 is older than the base 1.0.1",
    },
    { name: "zipalign breaks", env: { FAKE_ALIGN: "fail" }, says: "the repack failed (exit 1)" },
    { name: "apksigner breaks", env: { FAKE_SIGN: "fail" }, says: "the repack failed (exit 1)" },
    {
      name: "verify-apk rejects the repacked APK",
      env: { FAKE_VERIFY: "fail" },
      says: "the repacked APK failed a check",
    },
  ];

  it.concurrent.each(cases)(
    "falls back to Gradle when $name",
    async ({ change, env = {}, says, ran = ["gradle"] }) =>
      nextRelease(async (checkout) => {
        change?.(checkout);
        const settings = Object.fromEntries(
          Object.entries(env).map(([name, value]) => [
            name,
            value === "GOOGLE" ? checkout.path("google.json") : value,
          ]),
        );
        const built = await checkout.build(settings);
        expect(built.out).toMatch(
          typeof says === "string" ? new RegExp(RegExp.escape(says), "u") : says,
        );
        expect(built.out).toContain("building with Gradle");
        expect(built.out).not.toContain("repacked, no Gradle build");
        expect(built.ran).toEqual(ran);
      }),
  );

  it("never repacks unless it is switched on", () =>
    nextRelease(async (checkout) => {
      for (const mode of ["off", "", "yes"]) {
        const built = await checkout.build({ HBOTS_REPACK: mode });
        expect(built).toMatchObject({ code: 0, ran: ["gradle"] });
        expect(built.out).not.toContain("repack: base is");
      }
    }));

  it("fails the build when Gradle's own APK fails a check: the fallback has no fallback", () =>
    nextRelease(async (checkout) => {
      checkout.inApp("release-cert.sha256", `${"c".repeat(64)}\n`);
      const built = await checkout.build();
      expect(built.code).not.toBe(0);
      expect(built.out).toContain("does not match release-cert.sha256");
      expect(built.out).not.toContain("kept this APK");
    }));

  it("keeps no base when the native inputs moved while Gradle ran", () =>
    nextRelease(async (checkout) => {
      checkout.inApp("modules/hbots-x/android/X.kt", "class Y");
      const built = await checkout.build({ FAKE_GRADLE_TOUCHES: "1" });
      expect(built.code).toBe(0);
      expect(built.out).toContain("the native inputs changed while Gradle ran");
      expect(built.out).toContain("this APK was not kept as a base");
    }));

  it("keeps no base from an APK that names its git commit", () =>
    nextRelease(async (checkout) => {
      checkout.inApp("modules/hbots-x/android/X.kt", "class Y");
      const built = await checkout.build({ FAKE_VCS: 'revision: "abc"\n' });
      expect(built.code).toBe(0);
      expect(built.out).toContain("names its git commit");
    }));

  it("drift check: equal builds change nothing, a difference switches repacking off", () =>
    nextRelease(async (checkout) => {
      const drift = "check-repack-drift.sh";
      const equal = await checkout.build({}, drift);
      expect(equal.out).toContain("2 entries differ, 0 unexplained");
      expect(equal).toMatchObject({ code: 0, ran: ["prebuild", "gradle"] });
      const planted = await checkout.build({ FAKE_DRIFT: "x" }, drift);
      expect(planted.out).toContain("DRIFT lib/arm64-v8a/libapp.so: content differs");
      expect(planted.code).toBe(1);
      const after = await checkout.build();
      expect(after.out).toContain("repacking is off, a drift check failed");
      expect(after).toMatchObject({ code: 0, ran: ["gradle"] });
      expect(await checkout.build({}, drift)).toMatchObject({ code: 1, ran: [] });
      expect(await checkout.build({ HBOTS_REPACK: "only" })).toMatchObject({ code: 1, ran: [] });
    }));

  it("drift check: runs no Gradle build when there is nothing to compare", () =>
    nextRelease(async (checkout) => {
      checkout.inApp("modules/hbots-x/android/X.kt", "class Y");
      const built = await checkout.build({}, "check-repack-drift.sh");
      expect(built).toMatchObject({ code: 0, ran: [] });
      expect(built.out).toContain("nothing to compare");
    }));

  it("keeps the three newest bases", () =>
    nextRelease(async (checkout) => {
      for (const source of ["B", "C", "D"]) {
        checkout.inApp("modules/hbots-x/android/X.kt", `class ${source}`);
        expect((await checkout.build()).ran).toEqual(["prebuild", "gradle"]);
      }
      const bases = NodeFS.readdirSync(checkout.path("store")).filter((name) =>
        name.startsWith("base-"),
      );
      expect(bases).toHaveLength(3);
      checkout.inApp("modules/hbots-x/android/X.kt", "class X");
      expect((await checkout.build()).out).toContain("native inputs changed since base");
    }));
});

describe("workspace packages with native code", () => {
  it.each(["android/build.gradle", "expo-module.config.json", "react-native.config.js"])(
    "refuses a linked package with %s",
    async (mark) => {
      const { repackKeyParts } = await import("./repackKey.ts");
      const checkout = fakeCheckout();
      try {
        checkout.write(`repo/packages/native/${mark}`, "{}");
        checkout.write("repo/packages/native/package.json", "{}");
        NodeFS.symlinkSync(
          checkout.path("repo/packages/native"),
          NodePath.join(checkout.app, "node_modules/native"),
        );
        const input = {
          appDir: checkout.app,
          repoRoot: checkout.path("repo"),
          env: {
            ANDROID_HOME: checkout.path("sdk"),
            JAVA_HOME: checkout.path("jdk"),
            HOME: checkout.path("home"),
          },
          abi: "arm64-v8a",
        };
        expect(() => repackKeyParts(input)).toThrow(
          "workspace package packages/native has native code",
        );
      } finally {
        checkout.remove();
      }
    },
  );
});

// The key names what Gradle reads by itself. These two fail when a new input appears in our own
// Gradle files or JS that nobody added to repackKey.ts.
describe("what the key must cover", () => {
  const app = NodePath.resolve(import.meta.dirname, "..");
  const files = (dir: string, keep: RegExp): Array<string> =>
    NodeFS.readdirSync(NodePath.join(app, dir), { withFileTypes: true }).flatMap((entry) => {
      const rel = NodePath.join(dir, entry.name);
      // Not Gradle's own outputs, which come and go while a build runs.
      if (entry.isDirectory())
        return /^(build|node_modules|\.gradle|\.cxx)$/u.test(entry.name) ? [] : files(rel, keep);
      return keep.test(entry.name) ? [NodePath.join(app, rel)] : [];
    });

  it("knows every environment variable our Gradle files read", () => {
    const known = new Set([
      ...TEST_ONLY_ENV,
      ...SIGNING_ENV,
      "HBOTS_QA_X86",
      "HBOTS_GOOGLE_SERVICES_JSON",
    ]);
    // A Gradle property: it can only come from places the key hashes (gradle.properties,
    // ORG_GRADLE_PROJECT_*) or from a -P in a build script, which the key hashes too.
    known.add("hbotsPinFile");
    const found = new Set<string>();
    for (const path of [
      ...files("modules", /\.gradle(\.kts)?$/u),
      ...files("plugins", /\.[cm]?[jt]s$/u),
    ])
      for (const match of NodeFS.readFileSync(path, "utf8").matchAll(
        /(?:getenv\(["']|environmentVariable\(["']|findProperty\(["']|process\.env\.|process\.env\[["'])([A-Za-z_][\w.]*)/gu,
      ))
        found.add(match[1] ?? "");
    expect(found.size).toBeGreaterThan(0);
    expect([...found].filter((name) => !known.has(name))).toEqual([]);
  });

  it("finds no native code that reads BuildConfig's version, which a repack leaves at the base's", () => {
    const readers = files("modules", /\.(kt|java)$/u).filter((path) =>
      /BuildConfig\.VERSION_(NAME|CODE)/u.test(NodeFS.readFileSync(path, "utf8")),
    );
    expect(readers).toEqual([]);
  });
});

describe("apkZip", () => {
  const apk = () => writeZip([fakeEntry("a", "one"), fakeEntry("b", "two", 0)]);

  it("reads back what it writes, to the byte", () => {
    const zip = apk();
    expect(writeZip(readZip(zip))).toEqual(zip);
    expect(readZip(zip).map((entry) => contentOf(entry).toString())).toEqual(["one", "two"]);
  });

  it("refuses a zip it does not fully understand", () => {
    const odd = apk();
    odd.writeUInt16LE(12, odd.indexOf(Buffer.from("PK\u0001\u0002", "latin1")) + 10);
    expect(() => readZip(odd)).toThrow();
    expect(() => readZip(writeZip([fakeEntry("a", "1"), fakeEntry("a", "2")]))).toThrow();
    expect(() => readZip(apk().subarray(0, 40))).toThrow();
    const [entry] = readZip(apk());
    expect(() => entry && contentOf({ ...entry, crc: 1 })).toThrow();
  });

  it("sets the manifest version, and refuses when the version text has another use", () => {
    const next = setManifestVersion(fakeManifest("1.0.1", 1000001), "1.0.10", 1000010);
    expect(manifestVersion(next)).toEqual({ name: "1.0.10", code: 1000010 });
    expect(next.readUInt32LE(4)).toBe(next.length);
    expect(setManifestVersion(fakeManifest("1.0.1", 1000001), "1.0.1", 1000001)).toEqual(
      fakeManifest("1.0.1", 1000001),
    );
    expect(() => setManifestVersion(Buffer.from("<manifest/>"), "1.0.1", 1)).toThrow();
  });
});

describe("checkPacked and compareApks", () => {
  const manifest = fakeEntry("AndroidManifest.xml", fakeManifest("1.0.2", 1000002));
  const lib = fakeEntry("lib/arm64-v8a/a.so", "native");

  it("refuses an APK that differs from its base outside the three entries", () => {
    expect(() => checkPacked([manifest, lib], [manifest, lib])).not.toThrow();
    expect(() => checkPacked([manifest, lib], [manifest])).toThrow("other entries");
    expect(() => checkPacked([manifest, lib], [lib, manifest])).toThrow("differs from the base");
    expect(() => checkPacked([manifest, lib], [manifest, fakeEntry(lib.name, "patched")])).toThrow(
      "changed in the repack",
    );
    expect(() =>
      checkPacked([manifest, lib], [manifest, fakeEntry(lib.name, "native", 0)]),
    ).toThrow("differs from the base");
  });

  it("calls everything it cannot explain drift", () => {
    const zip = (...entries: Array<Parameters<typeof checkPacked>[0][number]>) =>
      writeZip([manifest, ...entries]);
    const dex = (text: string) => fakeEntry("classes.dex", `dex\n035\0${"h".repeat(24)}${text}`);
    const drift = (left: Buffer, right: Buffer) =>
      compareApks(left, right, "1.0.1")
        .filter((entry) => !entry.known)
        .map((entry) => entry.name);
    expect(drift(zip(lib), zip(lib))).toEqual([]);
    expect(drift(zip(lib), zip())).toEqual([lib.name]);
    expect(drift(zip(lib), zip(fakeEntry(lib.name, "patched")))).toEqual([lib.name]);
    expect(drift(zip(lib), zip(fakeEntry(lib.name, "native", 0)))).toEqual([lib.name]);
    expect(drift(zip(dex("v=1.0.2;")), zip(dex("v=1.0.1;")))).toEqual([]);
    expect(drift(zip(dex("v=1.0.2;")), zip(dex("v=1.0.1!")))).toEqual(["classes.dex"]);
    expect(drift(zip(dex("v=1.0.2;")), zip(dex("v=1.0.0;")))).toEqual(["classes.dex"]);
    expect(
      drift(
        zip(fakeEntry("assets/dexopt/baseline.prof", "a")),
        zip(fakeEntry("assets/dexopt/baseline.prof", "b")),
      ),
    ).toEqual(["assets/dexopt/baseline.prof"]);
  });
});
