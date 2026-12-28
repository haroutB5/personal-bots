/**
 * Does a shell command wait for an hbots release?
 *
 * A bot that waits for an armed release keeps the server busy, and the release
 * waits for a server that is not busy: neither ends (17 and 28 Dec 2026). This
 * finds such a command so it can be refused while a release is armed.
 *
 * Narrow on purpose. It needs both a wait (until, while, a loop with a sleep,
 * tail -f, journalctl -f, watch, inotifywait, a sleep over 10 seconds) and a
 * release (an `hbots-release-run` unit or a `restart-<version>` result or log)
 * that the wait is about. A single look is never one, and neither is text in
 * quotes, comments or a file being written. It reads shell text only: a loop
 * inside a script file or in Python is not seen.
 */

/** A sleep up to this long before a look is not a wait worth refusing. */
const SHORT_SLEEP_SECONDS = 10;
/** Longer text is generated, not typed; scanning it is not worth the time. */
const MAX_COMMAND_CHARS = 20_000;
const MAX_NESTING = 4;

const RELEASE_MENTION =
  /hbots-release-run|hbots-release[\w.-]*\*|restart-["']?(?:\d|[*?$[{])[^\s;|&]*(?:result|\.log)/;

interface ShellText {
  /** Same length as `source`; quoted text and comments are blanks, `$(...)` stays. */
  readonly code: string;
  /** The command with comments and written files blanked. */
  readonly source: string;
  /** Scripts given to `sh -c`, `eval` or a shell's standard input. */
  readonly nested: ReadonlyArray<string>;
}

const RUNS_NEXT_STRING = /(?:\b(?:ba|z|da|k)?sh\b(?:\s+-[\w-]+)*\s+-[A-Za-z0-9_]*c|\beval)\s+$/;
const RUNS_STDIN = /(?:^|[\s;|&(/])(?:ba|z|da|k)?sh(?:\s+-[\w-]+)*\s*$/;

function readShell(input: string): ShellText {
  const code = input.split("");
  const source = input.split("");
  const nested: Array<string> = [];
  const heredocs: Array<{ readonly end: string; readonly tabs: boolean; readonly runs: boolean }> =
    [];
  const hide = (target: Array<string>, from: number, to: number) => {
    for (let at = from; at < to; at += 1) if (target[at] !== "\n") target[at] = " ";
  };
  /** Closers of the open `$(`, `(`, backtick and double-quote levels. */
  const stack: Array<")" | "`" | '"'> = [];
  const stringStarts: Array<number> = [];
  /** Only the words just before a quote decide whether a shell runs it. */
  const before = (index: number) => input.slice(Math.max(0, index - 80), index);
  let at = 0;
  while (at < input.length) {
    const char = input[at]!;
    const inString = stack.at(-1) === '"';
    if (char === "\\") {
      hide(code, at, Math.min(at + 2, input.length));
      at += 2;
      continue;
    }
    if (inString) {
      if (char === '"') {
        stack.pop();
        const from = stringStarts.pop()!;
        if (RUNS_NEXT_STRING.test(before(from))) {
          nested.push(input.slice(from + 1, at).replace(/\\(["\\$`])/g, "$1"));
        }
        code[at] = " ";
        at += 1;
      } else if (char === "$" && input[at + 1] === "(") {
        stack.push(")");
        code[at] = " ";
        at += 2;
      } else if (char === "`") {
        stack.push("`");
        code[at] = "(";
        at += 1;
      } else {
        hide(code, at, at + 1);
        at += 1;
      }
      continue;
    }
    if (char === "'") {
      const close = input.indexOf("'", at + 1);
      const end = close === -1 ? input.length : close;
      if (RUNS_NEXT_STRING.test(before(at))) nested.push(input.slice(at + 1, end));
      hide(code, at, end + 1 > input.length ? input.length : end + 1);
      at = end + 1;
      continue;
    }
    if (char === '"') {
      stack.push('"');
      stringStarts.push(at);
      code[at] = " ";
      at += 1;
      continue;
    }
    if (char === "`") {
      if (stack.at(-1) === "`") {
        stack.pop();
        code[at] = ")";
      } else {
        stack.push("`");
        code[at] = "(";
      }
      at += 1;
      continue;
    }
    if (char === "$" && input[at + 1] === "{") {
      // `${LOG}` is one word, not a block.
      const close = input.indexOf("}", at);
      const stop = close === -1 ? input.length : close + 1;
      hide(code, at, stop);
      at = stop;
      continue;
    }
    if (char === "(") stack.push(")");
    if (char === ")" && stack.at(-1) === ")") stack.pop();
    if (char === "#" && (at === 0 || /[\s;|&(]/.test(input[at - 1]!))) {
      const end = input.indexOf("\n", at);
      const stop = end === -1 ? input.length : end;
      hide(code, at, stop);
      hide(source, at, stop);
      at = stop;
      continue;
    }
    if (char === "<" && input[at + 1] === "<" && input[at + 2] !== "<") {
      const opener = /^<<(-?)\s*(?:'([^'\n]+)'|"([^"\n]+)"|\\?([\w.-]+))/.exec(
        input.slice(at, at + 200),
      );
      if (opener !== null) {
        const lineStart = input.lastIndexOf("\n", at) + 1;
        heredocs.push({
          end: opener[2] ?? opener[3] ?? opener[4]!,
          tabs: opener[1] === "-",
          runs: RUNS_STDIN.test(input.slice(lineStart, at)),
        });
        hide(code, at, at + opener[0].length);
        at += opener[0].length;
        continue;
      }
    }
    if (char === "\n" && heredocs.length > 0) {
      let from = at + 1;
      for (const heredoc of heredocs.splice(0)) {
        let line = from;
        while (line < input.length) {
          const next = input.indexOf("\n", line);
          const lineEnd = next === -1 ? input.length : next;
          const text = input.slice(line, lineEnd);
          if ((heredoc.tabs ? text.replace(/^\t+/, "") : text) === heredoc.end) break;
          line = lineEnd + 1;
        }
        const bodyEnd = Math.min(line, input.length);
        if (heredoc.runs) nested.push(input.slice(from, bodyEnd));
        const close = input.indexOf("\n", bodyEnd);
        const stop = close === -1 ? input.length : close;
        hide(code, from, stop);
        hide(source, from, stop);
        from = Math.min(stop + 1, input.length);
      }
      at = Math.max(at + 1, from - 1);
      continue;
    }
    at += 1;
  }
  return { code: code.join(""), source: source.join(""), nested };
}

/** A shell word that starts a command: after a separator, a keyword or a bracket. */
const COMMAND_START = String.raw`(?:^|[;&|\n(){}!]|\b(?:do|then|else|elif|if|time)\b)\s*`;
const LOOP_WORD = new RegExp(`(${COMMAND_START})(until|while|for|select|done)(?=[\\s;)]|$)`, "g");

interface Loop {
  readonly word: string;
  readonly start: number;
  readonly end: number;
}

function findLoops(code: string): ReadonlyArray<Loop> {
  const loops: Array<Loop> = [];
  const open: Array<{ readonly word: string; readonly start: number }> = [];
  LOOP_WORD.lastIndex = 0;
  for (let match = LOOP_WORD.exec(code); match !== null; match = LOOP_WORD.exec(code)) {
    const word = match[2]!;
    const start = match.index + match[1]!.length;
    // Step back over the word's last letter only, so a separator can serve two words.
    LOOP_WORD.lastIndex = start + word.length;
    if (word !== "done") {
      open.push({ word, start });
      continue;
    }
    const loop = open.pop();
    if (loop === undefined) continue;
    // What is redirected or piped into the loop belongs to it.
    const rest = /^[^;&|\n)]*/.exec(code.slice(start))![0].length;
    loops.push({ ...loop, end: start + rest });
  }
  for (const loop of open) loops.push({ ...loop, end: code.length });
  return loops;
}

interface SimpleCommand {
  readonly name: string;
  readonly args: string;
  readonly start: number;
  readonly end: number;
}

/** Words before the real command: `timeout 600 nohup tail`, `X=1 sleep`, `do sleep`. */
const PREFIX_WORD =
  /^\s*(?:(?:do|then|else|elif|if|while|until|time|exec|command|nohup|setsid|sudo|builtin|!)(?=\s)|(?:timeout|env|nice|ionice|stdbuf)(?:\s+-{1,2}[\w=.-]+)*(?:\s+\d+(?:\.\d+)?[smhd]?)?(?=\s)|[A-Za-z_][A-Za-z0-9_]*=\S*(?=\s))/;

function simpleCommands(code: string): ReadonlyArray<SimpleCommand> {
  const commands: Array<SimpleCommand> = [];
  for (const match of code.matchAll(/[^;&|\n(){}]+/g)) {
    let text = match[0];
    let start = match.index;
    for (let prefix = PREFIX_WORD.exec(text); prefix !== null; prefix = PREFIX_WORD.exec(text)) {
      start += prefix[0].length;
      text = text.slice(prefix[0].length);
    }
    const word = /^\s*(\S+)/.exec(text);
    if (word === null) continue;
    commands.push({
      name: word[1]!.split("/").pop()!,
      args: text.slice(word[0].length),
      start,
      end: match.index + match[0].length,
    });
  }
  return commands;
}

const SLEEP_UNIT_SECONDS: Readonly<Record<string, number>> = { s: 1, m: 60, h: 3600, d: 86_400 };

/** Seconds a `sleep` takes; a variable or arithmetic counts as long. */
function sleepSeconds(args: string): number {
  const words = args.trim().split(/\s+/);
  let total = 0;
  for (const word of words) {
    const match = /^(\d+(?:\.\d+)?|\.\d+)([smhd]?)$/.exec(word);
    if (match === null) return Number.POSITIVE_INFINITY;
    total += Number(match[1]) * (SLEEP_UNIT_SECONDS[match[2]!] ?? 1);
  }
  return total;
}

export type ReleaseWaitKind =
  /** The command waits for the release itself. */
  | "release"
  /** A loop that runs heavy-job.sh again and again: refused every time while a release is armed. */
  | "retry-loop";

/** What kind of wait on a release this command is, or null for anything else. */
export function releaseWaitKind(command: string, depth = 0): ReleaseWaitKind | null {
  if (command.length > MAX_COMMAND_CHARS || depth > MAX_NESTING) return null;
  if (!RELEASE_MENTION.test(command) && !command.includes("heavy-job.sh")) return null;
  const { code, source, nested } = readShell(command);
  const inner = nested.map((script) => releaseWaitKind(script, depth + 1));
  if (inner.includes("release")) return "release";

  // Names that stand for the release: variables and functions whose text mentions it.
  const names: Array<string> = [];
  for (const match of source.matchAll(
    /(?:^|[\s;&|(])([A-Za-z_][A-Za-z0-9_]*)=((?:"[^"]*"|'[^']*'|\$\([^)]*\)|[^\s;&|])*)/g,
  )) {
    if (RELEASE_MENTION.test(match[2]!)) names.push(`\\$\\{?${match[1]!}\\b`);
  }
  for (const match of source.matchAll(/([A-Za-z_][\w-]*)\s*\(\)\s*\{([^}]*)\}/g)) {
    if (RELEASE_MENTION.test(match[2]!)) names.push(`(?<![\\w-])${match[1]!}(?![\\w-]|\\s*\\(\\))`);
  }
  const alias = names.length === 0 ? null : new RegExp(names.join("|"));
  const aboutRelease = (from: number, to: number) => {
    const text = source.slice(from, to);
    return RELEASE_MENTION.test(text) || (alias !== null && alias.test(text));
  };

  const commands = simpleCommands(code);
  const within = (span: { readonly start: number; readonly end: number }) =>
    commands.filter((entry) => entry.start >= span.start && entry.end <= span.end + 1);
  const loops = findLoops(code);
  const waits = (loop: Loop) => {
    const sleeps = within(loop).some((entry) => entry.name === "sleep");
    if (loop.word === "until") return true;
    // `while read line` and `for file in ...` work through a list unless they also sleep.
    if (loop.word === "while" && !/^while\s+(?:\w+=\S*\s+)*\bread\b/.test(code.slice(loop.start))) {
      return true;
    }
    return sleeps;
  };
  const waitLoops = loops.filter(waits);
  if (waitLoops.some((loop) => aboutRelease(loop.start, loop.end))) return "release";

  for (const entry of commands) {
    const follows =
      entry.name === "tail"
        ? /(?:^|\s)(?:-[A-Za-z0-9_]*[fF][A-Za-z0-9_]*|--follow\S*|--retry)(?=\s|$)/.test(entry.args)
        : entry.name === "journalctl"
          ? /(?:^|\s)(?:-(?:\w+)?f(?:\w+)?|--follow)(?=\s|$)/.test(entry.args)
          : entry.name === "watch" || entry.name === "inotifywait";
    if (follows && aboutRelease(entry.start, entry.end)) return "release";
  }

  const longSleep = commands.some(
    (entry) =>
      entry.name === "sleep" &&
      sleepSeconds(entry.args) > SHORT_SLEEP_SECONDS &&
      // A sleep inside another loop belongs to what that loop is about.
      !loops.some((loop) => entry.start >= loop.start && entry.end <= loop.end + 1),
  );
  if (longSleep && RELEASE_MENTION.test(source)) return "release";

  if (
    inner.includes("retry-loop") ||
    waitLoops.some(
      (loop) =>
        within(loop).some((entry) => entry.name === "heavy-job.sh") &&
        within(loop).some((entry) => entry.name === "sleep"),
    )
  ) {
    return "retry-loop";
  }
  return null;
}
