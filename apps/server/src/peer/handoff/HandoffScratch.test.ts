import * as NodeZlib from "node:zlib";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as HandoffScratch from "./HandoffScratch.ts";

interface RawEntry {
  readonly name: string;
  readonly type?: string;
  readonly body?: string;
  readonly mode?: number;
  readonly link?: string;
  /** Header size when it should not match the body. */
  readonly size?: number;
}

const header = (entry: RawEntry) => {
  const block = Buffer.alloc(512);
  const type = entry.type ?? "0";
  const octal = (value: number, length: number) =>
    `${value.toString(8).padStart(length - 1, "0")}\0`;
  block.write(entry.name, 0, 100);
  block.write(octal(entry.mode ?? (type === "5" ? 0o755 : 0o644), 8), 100);
  block.write(octal(0, 8), 108);
  block.write(octal(0, 8), 116);
  block.write(octal(entry.size ?? Buffer.byteLength(entry.body ?? ""), 12), 124);
  block.write(octal(0, 12), 136);
  block.write("        ", 148);
  block.write(type, 156);
  block.write(entry.link ?? "", 157, 100);
  block.write("ustar\x0000", 257);
  block.write(
    `${octal(
      block.reduce((sum, byte) => sum + byte, 0),
      7,
    )} `,
    148,
  );
  return block;
};

const root: RawEntry = { name: "./", type: "5" };
const archive = (...entries: ReadonlyArray<RawEntry>) =>
  Buffer.concat([
    ...entries.flatMap((entry) => {
      const body = Buffer.from(entry.body ?? "");
      return [header(entry), body, Buffer.alloc((512 - (body.length % 512)) % 512)];
    }),
    Buffer.alloc(1024),
  ]);

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const base = yield* fs.makeTempDirectoryScoped({ prefix: "t3-handoff-scratch-" });
  const scratch = path.join(base, "scratch");
  const folder = path.join(scratch, "chat");
  const out = path.join(base, "out");
  const target = path.join(base, "target");
  for (const dir of [folder, out, target]) yield* fs.makeDirectory(dir, { recursive: true });
  return { fs, path, base, scratch, folder, out, target };
});

it.layer(NodeServices.layer)("HandoffScratch", (it) => {
  it.effect("carries files, empty folders, modes and awkward names", () =>
    Effect.gen(function* () {
      const { fs, path, scratch, folder, out, target } = yield* setup;
      const long = `${"long-".repeat(30)}é.txt`;
      const big = new Uint8Array(3_000_000).map((_, index) => index % 251);
      yield* fs.makeDirectory(path.join(folder, "empty"));
      yield* fs.makeDirectory(path.join(folder, "a", "b"), { recursive: true });
      yield* fs.writeFile(path.join(folder, "a", "b", "big.bin"), big);
      yield* fs.writeFileString(path.join(folder, "@literal"), "at");
      yield* fs.writeFileString(path.join(folder, "none"), "");
      yield* fs.writeFileString(path.join(folder, long), "long");
      yield* fs.writeFileString(path.join(folder, "run.sh"), "#!/bin/sh\n");
      yield* fs.chmod(path.join(folder, "run.sh"), 0o755);
      const { bundlePath, bundleBytes } = yield* HandoffScratch.pack(scratch, folder, out);
      assert.equal(Number((yield* fs.stat(bundlePath)).size), bundleBytes);
      yield* HandoffScratch.unpack(bundlePath, target);
      assert.deepEqual(
        (yield* fs.readDirectory(target, { recursive: true })).toSorted(),
        ["@literal", "a", "a/b", "a/b/big.bin", "empty", long, "none", "run.sh"].toSorted(),
      );
      assert.deepEqual(yield* fs.readFile(path.join(target, "a", "b", "big.bin")), big);
      assert.equal(yield* fs.readFileString(path.join(target, "@literal")), "at");
      assert.equal(yield* fs.readFileString(path.join(target, long)), "long");
      // The umask decides the rest of the mode.
      assert.equal((yield* fs.stat(path.join(target, "run.sh"))).mode & 0o700, 0o700);
    }),
  );

  it.effect("carries an empty folder", () =>
    Effect.gen(function* () {
      const { fs, scratch, folder, out, target } = yield* setup;
      const { bundlePath } = yield* HandoffScratch.pack(scratch, folder, out);
      yield* HandoffScratch.unpack(bundlePath, target);
      assert.deepEqual(yield* fs.readDirectory(target), []);
    }),
  );

  it.effect("refuses to pack links", () =>
    Effect.gen(function* () {
      const { fs, path, base, scratch, folder, out } = yield* setup;
      yield* fs.writeFileString(path.join(base, "secret"), "secret");
      for (const make of [fs.symlink, fs.link]) {
        const link = path.join(folder, "link");
        yield* make(path.join(base, "secret"), link);
        const error = yield* Effect.flip(HandoffScratch.pack(scratch, folder, out));
        assert.equal(error.reason, "refused");
        yield* fs.remove(link);
      }
    }),
  );

  it.effect("unpacks a plain archive written by another tar", () =>
    Effect.gen(function* () {
      const { fs, path, out, target } = yield* setup;
      const file = path.join(out, "in.tar");
      yield* fs.writeFile(
        file,
        archive(root, { name: "./dir/", type: "5" }, { name: "./dir/a.txt", body: "a" }),
      );
      yield* HandoffScratch.unpack(file, target);
      assert.equal(yield* fs.readFileString(path.join(target, "dir", "a.txt")), "a");
    }),
  );

  const good: RawEntry = { name: "./a.txt", body: "a" };
  const hostile: ReadonlyArray<readonly [string, Buffer]> = [
    ["a parent path", archive(root, { name: "./../escaped", body: "x" })],
    ["an absolute path", archive(root, { name: "/tmp/escaped", body: "x" })],
    ["a symbolic link", archive(root, { name: "./link", type: "2", link: "../escaped" })],
    ["a hard link", archive(root, good, { name: "./link", type: "1", link: "./a.txt" })],
    ["a FIFO", archive(root, { name: "./fifo", type: "6" })],
    ["a setuid file", archive(root, { name: "./suid", body: "x", mode: 0o4755 })],
    ["a Git folder", archive(root, { name: "./.GIT/", type: "5" })],
    ["a colon in a name", archive(root, { name: "./a:b", body: "x" })],
    ["a backslash in a name", archive(root, { name: "./a\\b", body: "x" })],
    ["a repeated name", archive(root, good, good)],
    ["too much data", archive(root, { name: "./huge", size: 60 * 1024 * 1024 })],
    [
      "a truncated file",
      archive(root, { name: "./cut", body: "x".repeat(2048) }).subarray(0, 1536),
    ],
    ["a broken header", Buffer.concat([header(root), Buffer.alloc(512, 0x41), Buffer.alloc(1024)])],
    ["gzip", NodeZlib.gzipSync(archive(root, good))],
    ["zstd", NodeZlib.zstdCompressSync(archive(root, good))],
    ["brotli", NodeZlib.brotliCompressSync(archive(root, good))],
    ["no root folder", archive({ name: "a.txt", body: "a" })],
    ["an empty file", Buffer.alloc(0)],
    [
      "too many entries",
      archive(
        root,
        ...Array.from({ length: 10_001 }, (_, index) => ({ name: `./d${index}/`, type: "5" })),
      ),
    ],
  ];
  it.effect.each(hostile)("refuses to unpack %s", ([, bytes]) =>
    Effect.gen(function* () {
      const { fs, path, base, out, target } = yield* setup;
      const file = path.join(out, "in.tar");
      yield* fs.writeFile(file, bytes);
      const error = yield* Effect.flip(HandoffScratch.unpack(file, target));
      assert.equal(error.code, "invalid_request");
      assert.isFalse(yield* fs.exists(path.join(base, "escaped")));
    }),
  );

  it.effect("never overwrites a file that is already there", () =>
    Effect.gen(function* () {
      const { fs, path, out, target } = yield* setup;
      const file = path.join(out, "in.tar");
      yield* fs.writeFileString(path.join(target, "a.txt"), "mine");
      yield* fs.writeFile(file, archive(root, good));
      yield* HandoffScratch.unpack(file, target).pipe(Effect.ignore);
      assert.equal(yield* fs.readFileString(path.join(target, "a.txt")), "mine");
    }),
  );
});
