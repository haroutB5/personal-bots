// @effect-diagnostics nodeBuiltinImport:off - Release tooling runs on the build machine.
// Reads and writes the APK zip for the repack (repackApk.ts). It accepts only the plain zips the
// Android Gradle plugin writes and throws on anything else, so an odd file means a Gradle build.
import * as NodeCrypto from "node:crypto";
import * as NodeZlib from "node:zlib";

export interface ApkEntry {
  readonly name: string;
  readonly method: number;
  readonly time: number;
  readonly crc: number;
  readonly rawSize: number;
  /** The bytes as stored in the zip (deflated when method is 8). */
  readonly data: Buffer;
}

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const UTF8_FLAG = 0x0800;

const refuse = (message: string): never => {
  throw new Error(`apk zip: ${message}`);
};

export function readZip(buf: Buffer): Array<ApkEntry> {
  let eocd = buf.length - 22;
  while (eocd >= 0 && buf.readUInt32LE(eocd) !== EOCD) eocd -= 1;
  if (eocd < 0) refuse("not a zip");
  const count = buf.readUInt16LE(eocd + 10);
  const start = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || start === 0xffffffff) refuse("zip64 is not supported");
  let at = start;
  const names = new Set<string>();
  const entries: Array<ApkEntry> = [];
  for (let index = 0; index < count; index += 1) {
    if (buf.readUInt32LE(at) !== CENTRAL) refuse("bad central directory");
    const flags = buf.readUInt16LE(at + 8);
    const method = buf.readUInt16LE(at + 10);
    const size = buf.readUInt32LE(at + 20);
    const nameLength = buf.readUInt16LE(at + 28);
    const local = buf.readUInt32LE(at + 42);
    const name = buf.toString("utf8", at + 46, at + 46 + nameLength);
    if ((flags & ~UTF8_FLAG) !== 0) refuse(`${name} has flags 0x${flags.toString(16)}`);
    if (method !== 0 && method !== 8) refuse(`${name} has compression method ${String(method)}`);
    if (names.has(name)) refuse(`${name} is in the zip twice`);
    names.add(name);
    if (buf.readUInt32LE(local) !== LOCAL) refuse(`${name} has no local header`);
    const localNameLength = buf.readUInt16LE(local + 26);
    if (buf.toString("utf8", local + 30, local + 30 + localNameLength) !== name)
      refuse(`${name} has another name in its local header`);
    const dataAt = local + 30 + localNameLength + buf.readUInt16LE(local + 28);
    if (dataAt + size > start) refuse(`${name} runs past the directory`);
    const entry: ApkEntry = {
      name,
      method,
      time: buf.readUInt32LE(at + 12),
      crc: buf.readUInt32LE(at + 16),
      rawSize: buf.readUInt32LE(at + 24),
      data: buf.subarray(dataAt, dataAt + size),
    };
    entries.push(entry);
    at += 46 + nameLength + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);
  }
  if (at !== eocd) refuse("bytes between the directory and its end");
  return entries;
}

/** The entry's real content, with its size and CRC checked (a bad disk or RAM bit shows here). */
export function contentOf(entry: ApkEntry): Buffer {
  const raw = entry.method === 0 ? entry.data : NodeZlib.inflateRawSync(entry.data);
  if (raw.length !== entry.rawSize || NodeZlib.crc32(raw) !== entry.crc)
    refuse(`${entry.name} does not match its size and CRC`);
  return raw;
}

export const entrySha256 = (entry: ApkEntry): string =>
  NodeCrypto.createHash("sha256").update(contentOf(entry)).digest("hex");

/** The same entry (name, time, compression method) with new content. */
export function withContent(entry: ApkEntry, raw: Buffer): ApkEntry {
  return {
    ...entry,
    rawSize: raw.length,
    crc: NodeZlib.crc32(raw),
    data: entry.method === 0 ? raw : NodeZlib.deflateRawSync(raw, { level: 9 }),
  };
}

/** Unaligned and unsigned: zipalign, then apksigner, come after. */
export function writeZip(entries: ReadonlyArray<ApkEntry>): Buffer {
  const chunks: Array<Buffer> = [];
  const central: Array<Buffer> = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const header = Buffer.alloc(30);
    header.writeUInt32LE(LOCAL, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(entry.method, 8);
    header.writeUInt32LE(entry.time, 10);
    header.writeUInt32LE(entry.crc, 14);
    header.writeUInt32LE(entry.data.length, 18);
    header.writeUInt32LE(entry.rawSize, 22);
    header.writeUInt16LE(name.length, 26);
    const directory = Buffer.alloc(46);
    directory.writeUInt32LE(CENTRAL, 0);
    directory.writeUInt16LE(20, 4);
    header.copy(directory, 6, 4, 30);
    directory.writeUInt32LE(offset, 42);
    central.push(directory, name);
    chunks.push(header, name, entry.data);
    offset += 30 + name.length + entry.data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(EOCD, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, directory, end]);
}

interface Manifest {
  readonly utf8: boolean;
  readonly strings: Array<string>;
  /** Everything after the string pool, copied, so it can be written to. */
  readonly body: Buffer;
  /** Offset in body of the typed versionCode value. */
  readonly codeAt: number;
  readonly nameIndex: number;
}

const POOL = 8;
const VERSION_CODE = 0x0101021b;
const VERSION_NAME = 0x0101021c;

function parseManifest(xml: Buffer): Manifest {
  if (xml.readUInt16LE(0) !== 3 || xml.readUInt16LE(POOL) !== 1)
    refuse("manifest is not binary XML");
  const poolSize = xml.readUInt32LE(POOL + 4);
  const count = xml.readUInt32LE(POOL + 8);
  if (xml.readUInt32LE(POOL + 12) !== 0) refuse("manifest string pool has styles");
  const utf8 = (xml.readUInt32LE(POOL + 16) & 0x100) !== 0;
  const stringsStart = xml.readUInt32LE(POOL + 20);
  const strings: Array<string> = [];
  for (let index = 0; index < count; index += 1) {
    let at = POOL + stringsStart + xml.readUInt32LE(POOL + 28 + index * 4);
    if (utf8) {
      at += xml.readUInt8(at) & 0x80 ? 2 : 1;
      let length = xml.readUInt8(at);
      at += 1;
      if (length & 0x80) {
        length = ((length & 0x7f) << 8) | xml.readUInt8(at);
        at += 1;
      }
      strings.push(xml.toString("utf8", at, at + length));
    } else {
      const length = xml.readUInt16LE(at);
      if (length & 0x8000) refuse("manifest has an oversized string");
      strings.push(xml.toString("utf16le", at + 2, at + 2 + length * 2));
    }
  }
  const body = Buffer.from(xml.subarray(POOL + poolSize));
  let resourceIds: Array<number> = [];
  let nameIndex = -1;
  let codeAt = -1;
  for (let at = 0; at < body.length; at += body.readUInt32LE(at + 4)) {
    const type = body.readUInt16LE(at);
    if (type === 0x0180) {
      resourceIds = [];
      for (let id = at + 8; id < at + body.readUInt32LE(at + 4); id += 4)
        resourceIds.push(body.readUInt32LE(id));
    }
    if (type !== 0x0102 || strings[body.readUInt32LE(at + 20)] !== "manifest") continue;
    const start = at + 16 + body.readUInt16LE(at + 24);
    const size = body.readUInt16LE(at + 26);
    for (let index = 0; index < body.readUInt16LE(at + 28); index += 1) {
      const attribute = start + index * size;
      const resource = resourceIds[body.readUInt32LE(attribute + 4)];
      if (resource === VERSION_CODE) codeAt = attribute + 16;
      if (resource === VERSION_NAME) nameIndex = body.readUInt32LE(attribute + 8);
    }
  }
  if (codeAt < 0 || strings[nameIndex] === undefined) refuse("manifest has no version");
  if (!/^\d+\.\d+\.\d+$/u.test(strings[nameIndex] ?? "")) refuse("manifest version is not x.y.z");
  return { utf8, strings, body, codeAt, nameIndex };
}

export function manifestVersion(xml: Buffer): { readonly name: string; readonly code: number } {
  const { strings, body, codeAt, nameIndex } = parseManifest(xml);
  return { name: strings[nameIndex] ?? "", code: body.readUInt32LE(codeAt) };
}

/** Binary AndroidManifest.xml with another versionName and versionCode, and nothing else changed. */
export function setManifestVersion(xml: Buffer, versionName: string, versionCode: number): Buffer {
  const { utf8, strings, body, codeAt, nameIndex } = parseManifest(xml);
  // The name lives in the shared string pool: an attribute elsewhere that points at the same
  // string would change with it.
  let uses = 0;
  for (let at = 0; at < body.length; at += body.readUInt32LE(at + 4)) {
    if (body.readUInt16LE(at) !== 0x0102) continue;
    const start = at + 16 + body.readUInt16LE(at + 24);
    const size = body.readUInt16LE(at + 26);
    for (let index = 0; index < body.readUInt16LE(at + 28); index += 1) {
      const attribute = start + index * size;
      if (body.readUInt8(attribute + 15) === 3 && body.readUInt32LE(attribute + 16) === nameIndex)
        uses += 1;
    }
  }
  if (uses !== 1) refuse(`the version string is used ${String(uses)} times in the manifest`);
  body.writeUInt32LE(versionCode, codeAt);
  const offsets = Buffer.alloc(strings.length * 4);
  const parts: Array<Buffer> = [];
  let length = 0;
  strings.forEach((old, index) => {
    const text = index === nameIndex ? versionName : old;
    offsets.writeUInt32LE(length, index * 4);
    let part: Buffer;
    if (utf8) {
      const bytes = Buffer.from(text, "utf8");
      const prefix = (size: number) => (size > 0x7f ? [0x80 | (size >> 8), size & 0xff] : [size]);
      part = Buffer.concat([
        Buffer.from([...prefix(text.length), ...prefix(bytes.length)]),
        bytes,
        Buffer.from([0]),
      ]);
    } else {
      const head = Buffer.alloc(2);
      head.writeUInt16LE(text.length, 0);
      part = Buffer.concat([head, Buffer.from(text, "utf16le"), Buffer.alloc(2)]);
    }
    parts.push(part);
    length += part.length;
  });
  const padding = Buffer.alloc((4 - (length % 4)) % 4);
  const header = Buffer.from(xml.subarray(POOL, POOL + 28));
  const stringsStart = 28 + strings.length * 4;
  header.writeUInt32LE(stringsStart + length + padding.length, 4);
  header.writeUInt32LE(stringsStart, 20);
  const result = Buffer.concat([xml.subarray(0, 8), header, offsets, ...parts, padding, body]);
  result.writeUInt32LE(result.length, 4);
  return result;
}
