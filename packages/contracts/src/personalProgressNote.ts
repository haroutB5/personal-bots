/**
 * The "latest progress" line of a working bot: one short, muted line under the
 * Working indicator of a chat and on the Bots list row, so a chat whose model
 * keeps its progress in thinking summaries (Sonnet) does not look blank.
 *
 * Shared by the client (which already holds the open chat's messages and
 * activities) and the server (which answers for the Bots list). Only two
 * sources are ever read: a reasoning / thinking message, and the TITLE of a
 * tool step. Tool output, tool arguments and step detail never feed it, and a
 * secret-looking run is blanked before the line is cut, so what is shown
 * cannot leak what a step handled.
 */

export const PERSONAL_PROGRESS_NOTE_MAX_CHARS = 120;

const HIDDEN = "[hidden]";

/**
 * A value after `=` or `:`: a quoted string, or a run up to the next space, quote or
 * separator. `[hidden]` itself is such a run, so masking twice changes nothing.
 */
const VALUE = String.raw`(?:"[^"\n]*"|'[^'\n]*'|[^\s"',;&|]+)`;

/** Words that name a credential, inside a longer name too (DB_PASSWORD, X-Api-Key). */
const SECRET_WORD = String.raw`(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|passphrase|credentials?|cookie|session[_-]?id)`;

/**
 * A short token still looks like one: a digit, `_`, `+`, `/` or `=` in it, or a capital
 * after its first letter. "Bearer of bad news" and "Basic Authentication" read as words.
 */
const tokenish = (chars: string) => String.raw`(?=[${chars}]*?(?:[0-9_+/=]|(?<=[${chars}])[A-Z]))`;
const BEARER_CHARS = String.raw`A-Za-z0-9._~+/\-`;
const BASIC_CHARS = String.raw`A-Za-z0-9+/`;

interface SecretPattern {
  readonly pattern: RegExp;
  /** Keep the named group `keep` in front of the marker ("--token [hidden]"). */
  readonly keepPrefix?: true;
  /** A match this says is ordinary text stays as it is. */
  readonly unless?: (match: string) => boolean;
}

/** Letters in humps: personalProgressNote is personal, Progress, Note; XMLHttp is XML, Http. */
const humpCount = (letters: string) =>
  (letters.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+/g) ?? []).length;

/**
 * One word of a path part (between `-` and `_`) that reads as a name: up to three
 * characters (v8a, _wt), digits, a short hex id (a commit, a release, a uuid's group), a
 * compact time (20261129T190814Z), or letters with at most one short digit run (t3code,
 * S3Control, arm64) whose humps run three letters or so (hbots, personalProgressNote,
 * README). Random base64 breaks these: digits all through it, humps a letter or two apart.
 */
function isNameWord(word: string): boolean {
  if (word.length <= 3 || /^(?:[0-9]+|[0-9a-f]{1,12}|[0-9]{8}T[0-9]{4,6}Z?)$/.test(word)) {
    return true;
  }
  const runs = word.match(/[A-Za-z]+|[0-9]+/g) ?? [];
  const digitRuns = runs.filter((run) => /^[0-9]/.test(run));
  if (digitRuns.length > 1 || digitRuns.some((run) => run.length > 4)) return false;
  let letters = 0;
  let humps = 0;
  for (const run of runs) {
    if (/^[0-9]/.test(run)) continue;
    const count = humpCount(run);
    if (run.length >= 3 && count > 1 && run.length / count < 3) return false;
    letters += run.length;
    humps += count;
  }
  return humps <= 1 || letters / humps >= 2.5;
}

/**
 * A long run that is a path (cd /home/me/repo/apps/x, -- packages/a/src/file, a link's
 * /api/v1/users/42/settings, routes/+page): two or more parts between `/`, each made of
 * name words. `=` padding, a `+` inside a part, a part of 40 characters or more, or any
 * part that does not read as names keeps the whole run hidden, so base64 with a `/` in it
 * is still a token. Checked against this repo's 9,177 long paths (0.7% still hidden) and
 * random base64 with a `/` and no `+` (5 shown in 100,000).
 */
function isPlainPath(run: string): boolean {
  if (/=|(?:^|[^/])\+/.test(run)) return false;
  const parts = run.split("/").filter((part) => part !== "");
  return (
    parts.length >= 2 &&
    parts.every((part) => {
      const name = part.replace(/^\+/, "");
      return name.length < 40 && name.split(/[-_]/).every(isNameWord);
    })
  );
}

/** Where a command's words run on: up to the next `;`, `&`, `|` or line, 200 at most. */
const SAME_COMMAND = String.raw`[^\n;&|]{0,200}?`;

/**
 * Runs that look like a credential, blanked before a line is trimmed. Order matters: the
 * forms that keep a readable prefix (a link's scheme, a flag, a query name) run before the
 * broad `NAME=value` rule.
 */
const SECRET_LIKE: ReadonlyArray<SecretPattern> = [
  // A link's user and password: https://[hidden]@host. The scheme starts a run (and is
  // short), so a long dotted run is read once, not again from each of its letters.
  {
    pattern: /(?<keep>(?<![a-z0-9+.-])[a-z][a-z0-9+.-]{0,31}:\/\/)[^\s/?#@'"`<>]+(?=@)/gi,
    keepPrefix: true,
  },
  // An Authorization header with its scheme: "Authorization: Basic dXNlcjpwYXNz".
  {
    pattern: new RegExp(
      String.raw`(?<![A-Za-z0-9])(?:proxy-)?authorization["']?\s*[=:]\s*(?:(?:basic|bearer|token|digest|negotiate|bot)\s+)?${VALUE}`,
      "gi",
    ),
  },
  // Case-sensitive on purpose: the capital test in `tokenish` must not match every letter.
  {
    pattern: new RegExp(
      String.raw`\b(?:[Bb]earer|BEARER)\s+(?:[${BEARER_CHARS}]{12,}=*|${tokenish(BEARER_CHARS)}[${BEARER_CHARS}]{4,}=*)`,
      "g",
    ),
  },
  {
    pattern: new RegExp(
      String.raw`\b(?:[Bb]asic|BASIC)\s+${tokenish(BASIC_CHARS)}[${BASIC_CHARS}]{4,}={0,2}`,
      "g",
    ),
  },
  // A flag and its value, with a space or `=`: --token [hidden], --client-secret=[hidden].
  {
    pattern: new RegExp(
      String.raw`(?<keep>(?<![\w-])--?(?:[A-Za-z0-9]+-)*(?:pass|${SECRET_WORD})(?:\s*=\s*|\s+))(?!-)${VALUE}`,
      "gi",
    ),
    keepPrefix: true,
  },
  // Short password flags of tools that take one: mysql -phunter2 (glued; `-p db` prompts),
  // sshpass -p x, redis-cli -a x, docker login -p x.
  {
    pattern: new RegExp(
      String.raw`(?<keep>(?<![\w-])(?:mysql(?:dump|admin|import|check|show|sh|binlog)?|mariadb(?:-?(?:dump|admin|import|check))?)\b${SAME_COMMAND}\s-p)(?![\s-])${VALUE}`,
      "g",
    ),
    keepPrefix: true,
  },
  {
    pattern: new RegExp(
      String.raw`(?<keep>(?<![\w-])(?:sshpass\b${SAME_COMMAND}\s-p|redis-cli\b${SAME_COMMAND}\s-a|(?:docker|podman|nerdctl|buildah|skopeo|helm\s+registry)\s+login\b${SAME_COMMAND}\s-p)\s*)(?![\s-])${VALUE}`,
      "g",
    ),
    keepPrefix: true,
  },
  // aws configure set aws_secret_access_key x (the value after a space, not `=`).
  {
    pattern: new RegExp(
      String.raw`(?<keep>\baws\s+configure\s+set\s+[A-Za-z0-9_.-]{0,64}?(?:secret|token|password)[A-Za-z0-9_.-]{0,64}\s+)(?!-)${VALUE}`,
      "gi",
    ),
    keepPrefix: true,
  },
  // curl -u user:password.
  {
    pattern:
      /(?<keep>(?<![\w-])(?:-u|--user)\s+)(?:"[^"\n]*:[^"\n]*"|'[^'\n]*:[^'\n]*'|[^\s:'"]+:[^\s'"]+)/g,
    keepPrefix: true,
  },
  // A query parameter that names a credential, in a link with or without a scheme.
  {
    pattern:
      /(?<keep>[?&][A-Za-z0-9_.-]{0,64}?(?:key|token|secret|passw(?:or)?d|pwd|pass|sig|signature|auth|credential|code|session)[A-Za-z0-9_.-]{0,64}=)[^&\s#'"`<>]+/gi,
    keepPrefix: true,
  },
  // A name that holds a credential word: DB_PASSWORD=x, "password": "x", X-Api-Key: x.
  // The name is taken whole (a lookahead and its backreference never backtrack), then must
  // end in the word and its suffix parts, so a long a.b.c or token_token run costs one pass.
  {
    pattern: new RegExp(
      String.raw`(?<![A-Za-z0-9_.-])(?=(?<name>[A-Za-z0-9_.-]+))\k<name>(?<=(?<![A-Za-z0-9])${SECRET_WORD}(?:[_.-][A-Za-z0-9]+)*)["']?\s*[=:]\s*${VALUE}`,
      "gi",
    ),
  },
  // Any environment-style assignment: GH_TOKEN=..., MYAPP_X=..., db_url=...
  {
    pattern: new RegExp(
      String.raw`(?<![\w$.\-/?&])(?:[A-Z][A-Z0-9_]+|[a-z][a-z0-9]*(?:_[a-z0-9]+)+)=${VALUE}`,
      "g",
    ),
  },
  { pattern: /\bPB_SECRET_[A-Z0-9_]+\s*[=:]\s*\S+/g },
  { pattern: /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/g },
  { pattern: /\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{16,}/g },
  { pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g },
  { pattern: /\bAKIA[0-9A-Z]{16}\b/g },
  { pattern: /\bAIza[0-9A-Za-z_-]{30,}/g },
  { pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g },
  // A long unbroken run of key characters: a hash, a token, base64. Not a path made of
  // names (1.67.73 review: an approval card showed `cd [hidden] && ls`).
  { pattern: /[A-Za-z0-9+/_-]{40,}={0,2}/g, unless: isPlainPath },
];

/** A summary block's title: bold, on a line of its own or right after the previous block. */
const SUMMARY_TITLE = /(?:^|\n|(?<=[.!?:)]))\*\*([^*\n]{2,150})\*\*(?=\n|$)/g;

/** A code fence or a rule is not a sentence. */
const FENCE_OR_RULE = /^(`{3,}|~{3,}|[-*_]{3,}\s*$)/;

/** The words of one line, without the markdown around them. */
export function plainLine(line: string): string {
  return line
    .trim()
    .replace(/^#{1,6}(\s+|$)/, "")
    .replace(/^>\s?/, "")
    .replace(/^(?:[-*+]|\d+[.)])\s+/, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/(\*\*|__)(.+?)\1/g, "$2")
    .replace(/(^|[^\w*])[*_]([^*_\s][^*_]*?)[*_](?=[^\w*]|$)/g, "$1$2")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function redact(line: string): string {
  let out = line;
  for (const { pattern, keepPrefix, unless } of SECRET_LIKE) {
    out = unless
      ? out.replace(pattern, (match: string) => (unless(match) ? match : HIDDEN))
      : keepPrefix
        ? out.replace(pattern, (...args) => {
            const groups = args.at(-1) as { readonly keep?: string } | undefined;
            return `${groups?.keep ?? ""}${HIDDEN}`;
          })
        : out.replace(pattern, HIDDEN);
  }
  return out;
}

/** The marker a hidden run is replaced with. */
export const PROGRESS_NOTE_HIDDEN = HIDDEN;

/** `text` with every credential-looking run replaced by "[hidden]". */
export function hideSecretLikeRuns(text: string): string {
  return redact(text);
}

/**
 * A command or tool input as the phone may show it (the chat's work row, a tool step, an
 * approval card): word for word, except that every credential-looking run is "[hidden]".
 * Paths and hosts stay, so the owner can still read what runs.
 */
export function maskCommandText(text: string): string {
  return redact(text);
}

function clip(line: string, max: number): string {
  if (line.length <= max) return line;
  return `${line.slice(0, max - 1).trimEnd()}…`;
}

/** One line as a note: plain, redacted, clipped; null when nothing readable is left. */
function noteFromLine(raw: string, max: number): string | null {
  if (FENCE_OR_RULE.test(raw.trim())) return null;
  const line = redact(plainLine(raw));
  return line.length > 0 && line !== HIDDEN ? clip(line, max) : null;
}

/**
 * A thinking message accumulates for the whole turn (its blocks run on, the
 * next block's title often straight after the last block's full stop), so its
 * NEWEST words are at the end. A summary block opens with its title in bold,
 * "**Reading the failing test**": the last such title is the latest progress.
 * Raw thinking has no titles; its last non-empty line stands in.
 */
export function progressNoteFromReasoning(
  text: string,
  max: number = PERSONAL_PROGRESS_NOTE_MAX_CHARS,
): string | null {
  const titles = [...text.matchAll(SUMMARY_TITLE)];
  for (let index = titles.length - 1; index >= 0; index -= 1) {
    const note = noteFromLine(titles[index]![1]!, max);
    if (note !== null) return note;
  }
  const lines = text.split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const note = noteFromLine(lines[index]!, max);
    if (note !== null) return note;
  }
  return null;
}

/** The note for a tool step: its title only ("Running tests"), plain and clipped. */
export function progressNoteFromToolTitle(
  title: string,
  max: number = PERSONAL_PROGRESS_NOTE_MAX_CHARS,
): string | null {
  for (const raw of title.split("\n")) {
    const note = noteFromLine(raw, max);
    if (note !== null) return note;
  }
  return null;
}

/**
 * The text of a tool step's note: its payload `title`, else its activity
 * summary without the "started" / "updated" / "completed" the runtime appends
 * ("Running tests started" reads as "Running tests"). Null when neither has
 * anything.
 */
export function toolStepNoteText(
  title: unknown,
  summary: string | null | undefined,
): string | null {
  if (typeof title === "string" && title.trim().length > 0) return title;
  const plain = (summary ?? "").replace(/\s+(started|updated|completed)$/i, "").trim();
  return plain.length > 0 ? plain : null;
}

export interface ProgressNoteSource {
  /** Raw text (reasoning) or title (tool step). */
  readonly text: string;
  /** ISO time it was last written, for picking the newest source. */
  readonly at: string;
}

/**
 * The newest of the latest reasoning message and the latest tool step title,
 * or null when neither yields a line. A reasoning message wins a tie or a
 * missing time: it is the richer sentence.
 */
export function pickProgressNote(input: {
  readonly reasoning?: ProgressNoteSource | null | undefined;
  readonly tool?: ProgressNoteSource | null | undefined;
  readonly max?: number;
}): string | null {
  const max = input.max ?? PERSONAL_PROGRESS_NOTE_MAX_CHARS;
  const reasoning =
    input.reasoning == null ? null : progressNoteFromReasoning(input.reasoning.text, max);
  const tool = input.tool == null ? null : progressNoteFromToolTitle(input.tool.text, max);
  if (reasoning === null) return tool;
  if (tool === null) return reasoning;
  const reasoningAt = Date.parse(input.reasoning?.at ?? "");
  const toolAt = Date.parse(input.tool?.at ?? "");
  if (Number.isFinite(reasoningAt) && Number.isFinite(toolAt) && toolAt > reasoningAt) return tool;
  return reasoning;
}
