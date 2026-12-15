// Phone-compat drift: closed string lists in packages/contracts that gained
// members upstream.
//
// The Android app (and any web bundle) decodes server payloads with the
// contracts it was built from. A literal union is a closed list: one value the
// old build does not know fails the whole decode. In 1.68.0, five new upstream
// keybinding commands made every 1.67.x phone reject server.getConfig, so no
// chat opened ("Loading chat") until 56ff11ad020 filtered them for old clients.
//
// This module finds every closed list in the contracts at two refs and reports
// the members upstream added. A policy file decides what each finding means:
//   hold    keybinding command lists, and lists known to reach the phone as a
//           closed decode: the run is held for a human;
//   safe    lists reviewed as client -> server only, or decoded leniently;
//   review  anything else: listed in the report; the old-APK emulator check
//           must pass before the candidate is called ready.

const TAG_FIELDS = new Set(["type", "_tag", "kind", "tag"]);

/** Replaces comments with spaces (same offsets), leaving strings intact. */
export function stripComments(src) {
  let out = "";
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (c === '"' || c === "'" || c === "`") {
      const q = c;
      let j = i + 1;
      while (j < n && src[j] !== q) {
        if (src[j] === "\\") j++;
        j++;
      }
      out += src.slice(i, j + 1);
      i = j + 1;
    } else if (c === "/" && d === "/") {
      let j = i;
      while (j < n && src[j] !== "\n") j++;
      out += " ".repeat(j - i);
      i = j;
    } else if (c === "/" && d === "*") {
      let j = src.indexOf("*/", i + 2);
      if (j < 0) j = n - 2;
      out += src.slice(i, j + 2).replace(/[^\n]/g, " ");
      i = j + 2;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** Index of the bracket closing the one at `open` (string-aware), or -1. */
function matchClose(src, open) {
  const pairs = { "[": "]", "(": ")", "{": "}" };
  const stack = [pairs[src[open]]];
  for (let i = open + 1; i < src.length; i++) {
    const c = src[i];
    if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < src.length && src[j] !== c) {
        if (src[j] === "\\") j++;
        j++;
      }
      i = j;
    } else if (pairs[c]) stack.push(pairs[c]);
    else if (c === stack.at(-1)) {
      stack.pop();
      if (stack.length === 0) return i;
    }
  }
  return -1;
}

/**
 * The string members of a pure list body ("a", 'b', ...OTHER_LIST) or null
 * when it holds anything else. Spreads are returned as refs and expanded from
 * the same file's lists afterwards.
 */
function pureStrings(body, refs = []) {
  const members = [];
  const rest = body
    .replace(/"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'/g, (_, a, b) => {
      members.push(a ?? b);
      return "";
    })
    .replace(/\.\.\.\s*([A-Za-z_$][\w$]*)/g, (_, name) => {
      refs.push(name);
      return "";
    });
  if (/[^\s,]/.test(rest)) return null;
  return members;
}

function lineBefore(src, pos) {
  const start = src.lastIndexOf("\n", pos - 1) + 1;
  return src.slice(start, pos);
}

/**
 * Closed string lists in one TypeScript source: Map key -> Set of members.
 * Keys are `<file>::<Owner>[.field]` for lists and `<file>::tag:<field>` for
 * the single-literal tags of a file's tagged structs (a new event type in a
 * union of structs is a new tag in that file).
 */
export function extractLists(source, file) {
  const src = stripComments(source);
  const lists = new Map();
  const spreads = new Map();
  const add = (key, members, refs = []) => {
    const set = lists.get(key) ?? new Set();
    for (const m of members) set.add(m);
    lists.set(key, set);
    if (refs.length) spreads.set(key, [...(spreads.get(key) ?? []), ...refs]);
  };
  const decls = [
    ...src.matchAll(/(?:^|\n)[ \t]*(?:export\s+)?(?:declare\s+)?(?:const|let|class)\s+(\w+)/g),
  ].map((m) => ({ name: m[1], at: m.index + m[0].length }));
  const ownerAt = (pos) => {
    let owner = "(top)";
    for (const d of decls) {
      if (d.at > pos) break;
      owner = d.name;
    }
    return owner;
  };
  const fieldAt = (pos) => {
    const m = /(\w+)\??\s*:\s*(?:[\w.]+(?:<[^>]*>)?\(\s*)*$/.exec(lineBefore(src, pos));
    return m ? m[1] : null;
  };
  const keyAt = (pos) => {
    const field = fieldAt(pos);
    return `${file}::${ownerAt(pos)}${field ? `.${field}` : ""}`;
  };

  // const NAME = [ "a", "b" ] as const
  for (const m of src.matchAll(/\bconst\s+(\w+)\s*(?::[^=;]+)?=\s*\[/g)) {
    const open = m.index + m[0].length - 1;
    const close = matchClose(src, open);
    if (close < 0 || !/^\s*as\s+const\b/.test(src.slice(close + 1, close + 20))) continue;
    const refs = [];
    const members = pureStrings(src.slice(open + 1, close), refs);
    if (members && members.length + refs.length > 0) add(`${file}::${m[1]}`, members, refs);
  }
  // Schema.Literals([ ... ])
  for (const m of src.matchAll(/\bSchema\.Literals\(\s*\[/g)) {
    const open = m.index + m[0].length - 1;
    const close = matchClose(src, open);
    if (close < 0) continue;
    const refs = [];
    const members = pureStrings(src.slice(open + 1, close), refs);
    if (members && members.length + refs.length > 0) add(keyAt(m.index), members, refs);
  }
  // Schema.Literals(SOME_LIST): the list itself is already keyed by name.
  // Schema.Literal("a", "b") (a list) or Schema.Literal("x") under a tag field
  for (const m of src.matchAll(/\bSchema\.Literal\(/g)) {
    const open = m.index + m[0].length - 1;
    const close = matchClose(src, open);
    if (close < 0) continue;
    const members = pureStrings(src.slice(open + 1, close));
    if (!members || members.length === 0) continue;
    if (members.length > 1) {
      add(keyAt(m.index), members);
      continue;
    }
    const field = fieldAt(m.index);
    if (field && TAG_FIELDS.has(field)) add(`${file}::tag:${field}`, members);
  }
  // Schema.TaggedStruct("x", ...), TaggedClass<..>()("x", ...), TaggedError, TaggedRequest
  for (const m of src.matchAll(
    /\bSchema\.Tagged(?:Struct|Class|Error|Request)\b(?:<[^>]*>)?(?:\(\))?\(\s*["']([^"']+)["']/g,
  )) {
    add(`${file}::tag:_tag`, [m[1]]);
  }
  // Expand spreads of same-file lists (a few rounds covers nested spreads).
  for (let round = 0; round < 4; round++) {
    for (const [key, refs] of spreads) {
      const set = lists.get(key);
      for (const ref of refs) for (const m of lists.get(`${file}::${ref}`) ?? []) set.add(m);
    }
  }
  for (const [key, set] of lists) if (set.size === 0) lists.delete(key);
  return lists;
}

export function extractAll(files) {
  const all = new Map();
  for (const [file, text] of files) {
    for (const [key, set] of extractLists(text, file)) all.set(key, set);
  }
  return all;
}

export const isContractSource = (path) =>
  /\.(ts|tsx)$/.test(path) && !/\.(test|spec)\.tsx?$/.test(path) && !path.includes("/__tests__/");

/**
 * Members upstream added to a list both sides already had. `ours` is what the
 * current phone build was made from (our base), `mergeBase` is upstream's last
 * merged state, `theirs` the nightly. A member counts as new when it is in
 * theirs but in neither ours nor the merge base. A list that is new in theirs
 * is not drift: no old build decodes it.
 */
export function diffLists({ ours, mergeBase, theirs }) {
  const findings = [];
  for (const [key, after] of theirs) {
    const before = ours.get(key);
    if (!before) continue;
    const old = mergeBase.get(key) ?? new Set();
    const added = [...after].filter((m) => !before.has(m) && !old.has(m)).sort();
    const removed = [...(old.size ? old : before)]
      .filter((m) => !after.has(m) && before.has(m))
      .sort();
    if (added.length || removed.length) findings.push({ key, added, removed });
  }
  return findings.sort((a, b) => a.key.localeCompare(b.key));
}

function matches(rule, key) {
  if (rule.key) return rule.key === key;
  if (rule.prefix) return key.startsWith(rule.prefix);
  if (rule.pattern) return new RegExp(rule.pattern).test(key);
  return false;
}

/** Adds `level` (hold | review | safe) and `why` to each finding. */
/** The marker in the base's old-client filter that says it is an allowlist per client generation. */
export const KEYBINDING_GUARD_FILE =
  "apps/server/src/personal/clientCompat/oldClientKeybindings.ts";
export const KEYBINDING_GUARD_MARKER = "hbots-compat:keybinding-allowlist";

/**
 * options.keybindingsGuarded: the base filters keybindings per client
 * generation (frozen allowlists, `openKeybindingCommands` gets everything),
 * so a new upstream command never reaches a phone that cannot decode it.
 */
export function classify(findings, policy, options = {}) {
  return findings.map((f) => {
    if (f.added.length === 0)
      return { ...f, level: "safe", why: "members removed only (old phones never receive them)" };
    if ((policy.keybindingLists ?? []).some((r) => matches(r, f.key))) {
      // The guard filters by command only: other lists in keybindings.ts (the
      // whenAst node types) still reach every phone.
      const commandList = /COMMANDS$/.test(f.key.split("::")[1] ?? "");
      return options.keybindingsGuarded && commandList
        ? {
            ...f,
            level: "safe",
            why: "new keybinding commands: filtered by the server for every client that does not declare openKeybindingCommands (1.67.x gets 1.67.95's commands, 1.68.0-1.68.1 get 1.68.1's).",
          }
        : {
            ...f,
            level: "hold",
            why: "new keybinding commands: a 1.67.x phone rejects the whole server config on one it does not know (the 1.68.0 'Loading chat' break), and this base's old-client filter is a fixed denylist that does not cover them. Needs the per-generation allowlist (openKeybindingCommands) first, or for a non-command list, a filter of its own.",
          };
    }
    const hold = (policy.hold ?? []).find((r) => matches(r, f.key));
    if (hold) return { ...f, level: "hold", why: hold.reason };
    const safe = (policy.safe ?? []).find((r) => matches(r, f.key));
    if (safe) return { ...f, level: "safe", why: safe.reason };
    return {
      ...f,
      level: "review",
      why: "closed list with new members; not yet reviewed. The previous phone build must pass the emulator check against the candidate.",
    };
  });
}

export function summarize(classified) {
  const by = (level) => classified.filter((f) => f.level === level);
  return { hold: by("hold"), review: by("review"), safe: by("safe") };
}
