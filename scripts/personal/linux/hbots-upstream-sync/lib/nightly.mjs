// Upstream nightly tags: v<semver>-nightly.<yyyymmdd>.<build> (pingdotgg/t3code).
// The daily sync merges only these tags, never raw upstream/main.

const NIGHTLY = /^v(\d+)\.(\d+)\.(\d+)-nightly\.(\d{8})\.(\d+)$/;

export function parseNightly(tag) {
  const m = NIGHTLY.exec(String(tag).trim());
  if (!m) return null;
  return {
    tag: m[0],
    semver: [Number(m[1]), Number(m[2]), Number(m[3])],
    date: m[4],
    build: Number(m[5]),
  };
}

/** Newer nightly sorts later. The build number grows across dates; the date breaks ties. */
export function compareNightly(a, b) {
  const x = typeof a === "string" ? parseNightly(a) : a;
  const y = typeof b === "string" ? parseNightly(b) : b;
  if (!x || !y) throw new Error(`not a nightly tag: ${!x ? a : b}`);
  if (x.date !== y.date) return x.date < y.date ? -1 : 1;
  if (x.build !== y.build) return x.build - y.build;
  for (let i = 0; i < 3; i++) if (x.semver[i] !== y.semver[i]) return x.semver[i] - y.semver[i];
  return 0;
}

export function sortNightlies(tags) {
  return tags.map(parseNightly).filter(Boolean).sort(compareNightly).map((n) => n.tag);
}

/**
 * The tag to merge: the newest nightly strictly newer than the newest one
 * already in our history. Null when nothing newer exists. `merged` is the list
 * of nightly tags reachable from the base (git tag --merged <base>).
 */
export function pickNightly(allTags, mergedTags) {
  const merged = sortNightlies(mergedTags);
  const last = merged.at(-1) ?? null;
  const all = sortNightlies(allTags);
  const newer = last ? all.filter((t) => compareNightly(t, last) > 0) : all;
  return { last, next: newer.at(-1) ?? null, skipped: newer.slice(0, -1) };
}

/** Short id used in branch and folder names: 20261215.6253 */
export function nightlyId(tag) {
  const n = parseNightly(tag);
  if (!n) throw new Error(`not a nightly tag: ${tag}`);
  return `${n.date}.${n.build}`;
}
