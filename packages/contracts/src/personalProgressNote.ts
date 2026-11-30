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
 * separator. `[hidden]` itself is such a run, so masking twice changes nothing. A quoted
 * string may span lines (KEY="line1⏎line2"); in double quotes and in a shell's ANSI-C quotes
 * ($'s3cret pass') a backslash escapes the next character, so "ab\"cd efgh" is one value.
 * Single quotes escape nothing, as in a shell; but an apostrophe between two letters may not
 * end one (DATA='{"note": "it's fine"}' hid only up to "it'", 1.67.74). That longer reading
 * (`SQ_APOSTROPHE`) is taken only on one line, with any double quotes in it closed, and up to
 * a quote that reads as a closing one: not after `=`, `:`, `$`, a space, a bracket or a
 * separator, and before a space, a separator, a bracket or the end. Otherwise the value ends
 * at the next quote, as in 1.67.73: `'a'b` is a shell joining two words, and
 * API_TOKEN='a'b && GH_TOKEN='s3cr3t value' must hide both values (review of 32a41959ab68,
 * which showed the second). `redact` also hides whatever 1.67.73's reading hides. The
 * alternatives other than the two single-quote readings never overlap, so a long or unclosed
 * quote costs one or two passes.
 */
const APOSTROPHE = String.raw`(?<=[A-Za-z])'(?=[A-Za-z])`;
const SQ_APOSTROPHE = String.raw`'(?=[^'\n]*[A-Za-z]'[A-Za-z])(?:[^'"\n]|"(?:[^"'\n]|${APOSTROPHE})*"|${APOSTROPHE})*(?<![\s=:,(\[{$|;&<>])'(?=[\s,;&|)}\]>"]|$)`;
const VALUE = String.raw`(?:\$'(?:[^'\\]|\\[^])*'|\$?"(?:[^"\\]|\\[^])*"|${SQ_APOSTROPHE}|'[^']*'|[^\s"',;&|]+)`;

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
  /** With `keepPrefix`: a quoted value keeps its quotes ("password": "[hidden]"), so JSON stays JSON. */
  readonly keepQuotes?: true;
  /** Rewrites the whole match itself (for a command whose password is a positional word). */
  readonly rewrite?: (match: string) => string;
  /** Left out of the plain reading (`PLAIN_SECRET_LIKE`): a rule 1.67.73 did not have. */
  readonly widens?: true;
}

const isUpper = (code: number) => code >= 65 && code <= 90;
const isLower = (code: number) => code >= 97 && code <= 122;
const isDigit = (code: number) => code >= 48 && code <= 57;

/** Digits, a short hex id (a commit, a release, a uuid's group), or a compact time (20261129T190814Z). */
const ID_WORD = /^(?:[0-9]+|[0-9a-f]{1,12}|[0-9]{8}T[0-9]{4,6}Z?)$/;

/**
 * Whether `text[from, to)`, one word of a path part (between `-` and `_`), reads as a name:
 * up to three characters (v8a, _wt), an id word, or letters with at most one digit run of up
 * to four (t3code, S3Control, arm64) whose humps run three letters or so (hbots, Claude,
 * personalProgressNote, XMLHttpRequest, README). A hump is what /[A-Z]+(?![a-z])|[A-Z]?[a-z]+/
 * takes: personal, Progress, Note; XML, Http. Random base64 fails: digits all through it, and
 * humps a letter or two apart. One pass, no allocation past the id test: the phone runs it on
 * every path a work row or an approval card shows.
 */
function isNameWord(text: string, from: number, to: number): boolean {
  if (to - from <= 3 || ID_WORD.test(text.slice(from, to))) return true;
  let digitRuns = 0;
  let letters = 0;
  let humps = 0;
  let at = from;
  while (at < to) {
    if (isDigit(text.charCodeAt(at))) {
      const start = at;
      while (at < to && isDigit(text.charCodeAt(at))) at += 1;
      digitRuns += 1;
      if (digitRuns > 1 || at - start > 4) return false;
      continue;
    }
    const start = at;
    let runHumps = 0;
    while (at < to) {
      const code = text.charCodeAt(at);
      if (isLower(code)) {
        runHumps += 1;
        while (at < to && isLower(text.charCodeAt(at))) at += 1;
      } else if (isUpper(code)) {
        const capitals = at;
        while (at < to && isUpper(text.charCodeAt(at))) at += 1;
        // "XMLHttp": XML is a hump, H starts the next; "README" at the end is one hump.
        if (at < to && isLower(text.charCodeAt(at))) {
          runHumps += at - capitals >= 2 ? 2 : 1;
          while (at < to && isLower(text.charCodeAt(at))) at += 1;
        } else {
          runHumps += 1;
        }
      } else {
        break;
      }
    }
    if (at === start) return false;
    const length = at - start;
    if (length >= 3 && runHumps > 1 && length / runHumps < 3) return false;
    letters += length;
    humps += runHumps;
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
  let parts = 0;
  let at = 0;
  while (at < run.length) {
    const code = run.charCodeAt(at);
    if (code === 61) return false; // `=`
    if (code === 47) {
      at += 1; // `/`
      continue;
    }
    // One part. A `+` after a `/` is a route file's (SvelteKit's +page); one anywhere else,
    // the run's first character too, is base64.
    if (code === 43 && at === 0) return false;
    const start = code === 43 ? at + 1 : at;
    let end = start;
    while (end < run.length && run.charCodeAt(end) !== 47) {
      const inner = run.charCodeAt(end);
      if (inner === 43 || inner === 61) return false;
      end += 1;
    }
    if (end - start >= 40) return false;
    parts += 1;
    let word = start;
    for (let index = start; index <= end; index += 1) {
      const inner = index < end ? run.charCodeAt(index) : 45;
      if (inner === 45 || inner === 95) {
        if (!isNameWord(run, word, index)) return false;
        word = index + 1;
      }
    }
    at = end;
  }
  return parts >= 2;
}

/**
 * `htpasswd` with its batch password hidden: with a `-b` flag the password is the third word
 * after the flags (file, user, password), or the second with `-n` (no file). Without `-b`
 * it prompts, and the line stays as it is.
 */
function hideHtpasswdPassword(command: string): string {
  const words = command.split(/([ \t]+)/u);
  let flags = "";
  let positional = 0;
  let batch: number | null = null;
  for (let index = 2; index < words.length; index += 2) {
    const word = words[index]!;
    if (positional === 0 && word.startsWith("-") && word.length > 1) {
      flags += word.slice(1);
      continue;
    }
    if (batch === null) {
      if (!flags.includes("b")) return command;
      batch = flags.includes("n") ? 2 : 3;
    }
    positional += 1;
    if (positional === batch) {
      words[index] = HIDDEN;
      return words.join("");
    }
  }
  return command;
}

/**
 * A header name that carries a credential, read whole: its last part (Session-Id and
 * Signature-256 count as one) is a credential word. Authorization, Proxy-Authorization,
 * Cookie, Set-Cookie, X-Api-Key, Api-Key, X-Auth-Token, X-Auth, X-Amz-Security-Token,
 * X-Hub-Signature-256, X-Session-Id, Private-Token. X-Key-Id, X-Pass-Through and
 * X-Forwarded-Pass end in other words, so they stay readable (review of 96f7c6884cd0).
 */
const HEADER_SECRET_NAME = String.raw`(?:[A-Za-z0-9]+-){0,8}(?:authorization|auth|authtoken|accesstoken|token|secret|password|passwd|passphrase|apikey|key|session(?:-?id)?|signature(?:-[0-9]+)?|credentials?|cookie)`;

/** Where a header flag's value starts: -H "…", -H"…", --header "…", --header="…". */
const HEADER_FLAG = String.raw`(?<![\w-])(?:-H|--header)\s*=?\s*`;

/** Where a command's words run on: up to the next `;`, `&`, `|` or line, 200 at most. */
const SAME_COMMAND = String.raw`[^\n;&|]{0,200}?`;

/** sudo, by its path or through env: sudo, /usr/bin/sudo, env sudo, env -i A=b sudo. */
const SUDO = String.raw`(?:env(?:\s+(?:-[A-Za-z]+|[A-Za-z_][A-Za-z0-9_]*=\S*))*\s+)?(?:/[\w.-]+)*/?sudo`;

/** sudo's flag that reads the password from stdin: -S, a cluster with S in it (-kS), --stdin. */
const SUDO_STDIN = String.raw`(?:-[A-Za-z]*S[A-Za-z]*|--stdin)(?![\w-])`;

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
  // A header given to curl or wget whose name is a credential's: the whole value up to the
  // quote that closes the header, since one can hold spaces and the other quote
  // (-H "Authorization: Bearer a'b c", -H 'Cookie: session="abc"'). Before the Authorization
  // rule, which takes one word. In double quotes a backslash escapes the next character.
  {
    pattern: new RegExp(
      String.raw`(?<keep>${HEADER_FLAG}"\s*${HEADER_SECRET_NAME}\s*:\s*)(?:[^"\\\n]|\\.)*(?=")`,
      "gi",
    ),
    keepPrefix: true,
  },
  {
    pattern: new RegExp(
      String.raw`(?<keep>${HEADER_FLAG}'\s*${HEADER_SECRET_NAME}\s*:\s*)[^'\n]*(?=')`,
      "gi",
    ),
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
  // openssl's pass phrase: -pass pass:x, -passin pass:x, -passout pass:x, and -k x.
  {
    pattern: new RegExp(String.raw`(?<keep>(?<![\w-])-pass(?:in|out)?\s+pass:)${VALUE}`, "g"),
    keepPrefix: true,
  },
  {
    pattern: new RegExp(
      String.raw`(?<keep>(?<![\w-])openssl\b${SAME_COMMAND}\s-k\s+)(?!-)${VALUE}`,
      "g",
    ),
    keepPrefix: true,
  },
  // ssh-keygen's new (-N) and old (-P) passphrase, both on one line (the command is looked
  // back for, so each flag matches); an empty one ('' or "") stays readable.
  {
    pattern: new RegExp(
      String.raw`(?<=(?<![\w-])ssh-keygen\b${SAME_COMMAND})(?<keep>\s-[NP]\s*)(?!-|''|"")${VALUE}`,
      "g",
    ),
    keepPrefix: true,
  },
  // smbclient -U user%password, lftp -u user,password.
  {
    pattern: new RegExp(
      String.raw`(?<keep>(?<![\w-])smbclient\b${SAME_COMMAND}\s(?:-U\s*|--user(?:=|\s+))["']?[^\s%'"]+%)[^\s'"]+`,
      "g",
    ),
    keepPrefix: true,
  },
  {
    pattern: new RegExp(
      String.raw`(?<keep>(?<![\w-])lftp\b${SAME_COMMAND}\s-u\s+["']?[^\s,'"]+,)[^\s'"]+`,
      "g",
    ),
    keepPrefix: true,
  },
  // htpasswd -b (batch): the password is a word after the file and user (after the user
  // alone with -n). Read word by word, since nothing marks it.
  {
    pattern: /(?<![\w-])htpasswd(?:[ \t]+[^\s;&|]+){1,12}/g,
    rewrite: hideHtpasswdPassword,
  },
  // npm's registry auth: npm config set //host/:_authToken x, and any _auth or _authToken
  // assignment (//host/:_auth=x, npm_config__auth=x, npmrc._authToken = "x"). A property in
  // code (config._auth = value) is hidden too: no form of it can be told apart from a
  // settings object's real credential (review of 96f7c6884cd0).
  {
    pattern: new RegExp(
      String.raw`(?<keep>(?<![\w-])(?:npm|pnpm|yarn)\s+config\s+set\s+[^\s=]{0,256}?(?<![A-Za-z0-9])_(?:authToken|auth|password)\s+)(?!-)${VALUE}`,
      "gi",
    ),
    keepPrefix: true,
  },
  {
    pattern: new RegExp(
      String.raw`(?<keep>(?<![A-Za-z0-9])_(?:authToken|auth|password)\s*=\s*)${VALUE}`,
      "gi",
    ),
    keepPrefix: true,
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
  // sshpass -p x, redis-cli -a x, mongosh -p x, docker login -p x, az login -p x.
  {
    pattern: new RegExp(
      String.raw`(?<keep>(?<![\w-])(?:mysql(?:dump|admin|import|check|show|sh|binlog)?|mariadb(?:-?(?:dump|admin|import|check))?)\b${SAME_COMMAND}\s-p)(?![\s-])${VALUE}`,
      "g",
    ),
    keepPrefix: true,
  },
  {
    pattern: new RegExp(
      String.raw`(?<keep>(?<![\w-])(?:sshpass\b${SAME_COMMAND}\s-p|redis-cli\b${SAME_COMMAND}\s-a|mongo(?:sh|dump|restore|export|import|stat|top|files)?\b${SAME_COMMAND}\s-p|(?:docker|podman|nerdctl|buildah|skopeo|helm\s+registry|az)\s+login\b${SAME_COMMAND}\s-p)\s*)(?![\s-])${VALUE}`,
      "g",
    ),
    keepPrefix: true,
  },
  // A password piped to sudo's -S (--stdin): echo pw | sudo -S apt update, printf '%s\n' pw |
  // sudo -kS x, yes pw | /usr/bin/sudo -S x, echo pw | env sudo -S x. What echo, printf or yes
  // prints, up to the pipe, at most 200 characters, so a long echo is read once (1.67.74; the
  // password is in the echo, not a flag).
  {
    pattern: new RegExp(
      String.raw`(?<keep>(?<![\w-])(?:echo|printf|yes)(?:\s+-[A-Za-z]+)*\s+)(?![\s|])[^\n;&|]{1,200}?(?=\s*\|\s*${SUDO}\b${SAME_COMMAND}\s${SUDO_STDIN})`,
      "g",
    ),
    keepPrefix: true,
    widens: true,
  },
  // The same password given as a here-string: sudo -S apt update <<< pw.
  {
    pattern: new RegExp(
      String.raw`(?<keep>(?<![\w-])${SUDO}\b(?=[^\n;&|]{0,400}<<<)${SAME_COMMAND}\s${SUDO_STDIN}${SAME_COMMAND}<<<\s*)(?![\s<])${VALUE}`,
      "g",
    ),
    keepPrefix: true,
    widens: true,
  },
  // aws configure set aws_secret_access_key x (the value after a space, not `=`).
  {
    pattern: new RegExp(
      String.raw`(?<keep>\baws\s+configure\s+set\s+[A-Za-z0-9_.-]{0,64}?(?:secret|token|password)[A-Za-z0-9_.-]{0,64}\s+)(?!-)${VALUE}`,
      "gi",
    ),
    keepPrefix: true,
  },
  // curl -u user:password. The user part takes no `:`, so an unclosed quote full of `a:` is
  // read once (review of 6b1e669dc286: 60 KB of `curl -u "a:a:…` took a second).
  {
    pattern:
      /(?<keep>(?<![\w-])(?:-u|--user)\s+)(?:"[^"\n:]*:[^"\n]*"|'[^'\n:]*:[^'\n]*'|[^\s:'"]+:[^\s'"]+)/g,
    keepPrefix: true,
  },
  // A query parameter that names a credential, in a link with or without a scheme.
  {
    pattern:
      /(?<keep>[?&][A-Za-z0-9_.-]{0,64}?(?:key|token|secret|passw(?:or)?d|pwd|pass|sig|signature|auth|credential|code|session)[A-Za-z0-9_.-]{0,64}=)[^&\s#'"`<>]+/gi,
    keepPrefix: true,
  },
  // A quoted name in JSON or a dict: "password": "x" reads "password": "[hidden]", still JSON.
  {
    pattern: new RegExp(
      String.raw`(?<keep>(?<q>["'])(?=(?<name>[A-Za-z0-9_.-]+))\k<name>(?<=(?<![A-Za-z0-9])${SECRET_WORD}(?:[_.-][A-Za-z0-9]+)*)\k<q>\s*:\s*)${VALUE}`,
      "gi",
    ),
    keepPrefix: true,
    keepQuotes: true,
  },
  // A name that holds a credential word: DB_PASSWORD=x, "password": "x", X-Api-Key: x.
  // The name is taken whole (a lookahead and its backreference never backtrack), then must
  // end in the word and its suffix parts, so a long a.b.c or token_token run costs one pass.
  {
    pattern: new RegExp(
      String.raw`(?<![A-Za-z0-9_.-])(?=(?<name>[A-Za-z0-9_.-]+))\k<name>(?<=(?<![A-Za-z0-9])${SECRET_WORD}(?:[_.-][A-Za-z0-9]+)*)["']?\s*[=:]\s*(?!(?<done>["']?)\[hidden\]\k<done>)${VALUE}`,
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

/** What one match of a pattern becomes. `args` are a replace callback's. */
function replacementFor(secret: SecretPattern, args: ReadonlyArray<unknown>): string {
  const match = args[0] as string;
  if (secret.rewrite) return secret.rewrite(match);
  if (secret.unless) return secret.unless(match) ? match : HIDDEN;
  if (!secret.keepPrefix) return HIDDEN;
  const groups = args.at(-1) as { readonly keep?: string } | string | undefined;
  const keep = (typeof groups === "object" ? groups.keep : undefined) ?? "";
  const quote = match.charAt(keep.length);
  const quoted =
    secret.keepQuotes === true &&
    (quote === '"' || quote === "'") &&
    match.length - keep.length >= 2 &&
    match.endsWith(quote);
  return quoted ? `${keep}${quote}${HIDDEN}${quote}` : `${keep}${HIDDEN}`;
}

/**
 * The rules as 1.67.73 read them: a single-quoted value ends at its next quote, and the rules
 * it did not have (`widens`) are left out. The longer readings can take a quote that a later
 * value opens or a double-quoted one holds, so a value 1.67.73 hid would show; `redact`
 * hides what either reading hides (review of 32a41959ab68).
 */
const PLAIN_SECRET_LIKE: ReadonlyArray<SecretPattern> = SECRET_LIKE.filter(
  (secret) => secret.widens !== true,
).map((secret) => {
  const source = secret.pattern.source.split(`${SQ_APOSTROPHE}|`).join("");
  return source === secret.pattern.source
    ? secret
    : { ...secret, pattern: new RegExp(source, secret.pattern.flags) };
});

/** Text the two readings may mask differently: an apostrophe between letters, or sudo. */
const READINGS_MAY_DIFFER = /[A-Za-z]'[A-Za-z]|sudo/;

function redactWith(line: string, rules: ReadonlyArray<SecretPattern>): string {
  let out = line;
  for (const secret of rules) {
    out =
      secret.unless || secret.keepPrefix || secret.rewrite
        ? out.replace(secret.pattern, (...args) => replacementFor(secret, args))
        : out.replace(secret.pattern, HIDDEN);
  }
  return out;
}

/**
 * Every credential-looking run of `line` as "[hidden]". Most text masks the same in both
 * readings and costs one pass of the rules; the rest is masked in both, and where the longer
 * reading shows anything the plain one hides, each run either hides is hidden.
 */
function redact(line: string): string {
  return READINGS_MAY_DIFFER.test(line) ? redactTracked(line).out : redactWith(line, SECRET_LIKE);
}

/** A run of masked text, `[at, at + length)`, that stands for `rawLength` characters of the text. */
interface MaskEdit {
  readonly at: number;
  readonly length: number;
  readonly rawLength: number;
}

/**
 * Where in `match` its replacement hides text: between what the two share in front of the
 * marker (a kept flag, a kept quote) and behind it. Null when nothing is hidden.
 */
function hiddenSpan(match: string, replacement: string): { from: number; to: number } | null {
  const marker = replacement.indexOf(HIDDEN);
  if (replacement === match || marker < 0) return null;
  const tail = replacement.length - replacement.lastIndexOf(HIDDEN) - HIDDEN.length;
  let from = 0;
  while (from < marker && from < match.length && match[from] === replacement[from]) from += 1;
  let back = 0;
  while (
    back < tail &&
    back < match.length - from &&
    match[match.length - 1 - back] === replacement[replacement.length - 1 - back]
  ) {
    back += 1;
  }
  return { from, to: match.length - back };
}

/**
 * `redactWith(text, rules)`'s hidden runs, each with how long it was in `text`, so a place in
 * the masked text maps back to one in the text (`rawLengthAt`). A run is only what a marker
 * stands for, never the flag or quotes kept in front of it; a run a later pass's marker
 * touches becomes part of that marker's run.
 */
function trackWith(
  text: string,
  rules: ReadonlyArray<SecretPattern>,
): { readonly out: string; readonly edits: MaskEdit[] } {
  let out = text;
  let edits: MaskEdit[] = [];
  for (const secret of rules) {
    const found: Array<{ readonly at: number; readonly length: number; readonly next: number }> =
      [];
    const replaced = out.replace(secret.pattern, (...args) => {
      const match = args[0] as string;
      const offset = args[typeof args.at(-1) === "string" ? args.length - 2 : args.length - 3];
      const replacement =
        secret.unless || secret.keepPrefix || secret.rewrite
          ? replacementFor(secret, args)
          : HIDDEN;
      const span = hiddenSpan(match, replacement);
      if (span) {
        found.push({
          at: (offset as number) + span.from,
          length: span.to - span.from,
          next: replacement.length - span.from - (match.length - span.to),
        });
      }
      return replacement;
    });
    if (found.length === 0) continue;
    // Runs and matches, in order, merged where they overlap; each merged run is measured in
    // the text (a run counts as its raw length) and in the new masked text (a match as its
    // replacement).
    const merged: MaskEdit[] = [];
    let shift = 0;
    let edit = 0;
    let match = 0;
    while (edit < edits.length || match < found.length) {
      const takeMatch =
        edit >= edits.length || (match < found.length && found[match]!.at < edits[edit]!.at);
      const start = takeMatch ? found[match]!.at : edits[edit]!.at;
      let stop = start;
      let raw = 0;
      let next = 0;
      for (;;) {
        if (edit < edits.length && edits[edit]!.at < Math.max(stop, start + 1)) {
          const run = edits[edit]!;
          raw += run.rawLength - run.length;
          stop = Math.max(stop, run.at + run.length);
          edit += 1;
        } else if (match < found.length && found[match]!.at < Math.max(stop, start + 1)) {
          const run = found[match]!;
          next += run.next - run.length;
          stop = Math.max(stop, run.at + run.length);
          match += 1;
        } else {
          break;
        }
      }
      merged.push({
        at: start + shift,
        length: stop - start + next,
        rawLength: stop - start + raw,
      });
      shift += next;
    }
    out = replaced;
    edits = merged;
  }
  return { out, edits };
}

/** The runs of `edits` as `[start, end)` in the text, in order. */
function rawRuns(edits: ReadonlyArray<MaskEdit>): Array<[number, number]> {
  const runs: Array<[number, number]> = [];
  let shift = 0;
  for (const edit of edits) {
    const start = edit.at + shift;
    runs.push([start, start + edit.rawLength]);
    shift += edit.rawLength - edit.length;
  }
  return runs;
}

/**
 * `redact(text)` with its runs (`trackWith`). Where the longer reading leaves any character
 * the plain one hides showing, the text is masked again with each run of either reading, or
 * of both where they touch, as one "[hidden]".
 */
function redactTracked(text: string): { readonly out: string; readonly edits: MaskEdit[] } {
  const longer = trackWith(text, SECRET_LIKE);
  if (!READINGS_MAY_DIFFER.test(text)) return longer;
  const plain = trackWith(text, PLAIN_SECRET_LIKE);
  const runs = rawRuns(longer.edits);
  const plainRuns = rawRuns(plain.edits);
  // Both lists are in order, so one walk finds a plain run no longer run holds.
  let next = 0;
  const covered = plainRuns.every(([start, end]) => {
    if (end <= start) return true;
    while (next < runs.length && runs[next]![1] < end) next += 1;
    return next < runs.length && runs[next]![0] <= start;
  });
  if (covered) return longer;
  const all = [...runs, ...plainRuns]
    .filter(([start, end]) => end > start)
    .sort((a, b) => a[0] - b[0]);
  let out = "";
  const edits: MaskEdit[] = [];
  let at = 0;
  for (let index = 0; index < all.length;) {
    const start = all[index]![0];
    let end = all[index]![1];
    index += 1;
    while (index < all.length && all[index]![0] <= end) {
      end = Math.max(end, all[index]![1]);
      index += 1;
    }
    out += text.slice(at, start);
    edits.push({ at: out.length, length: HIDDEN.length, rawLength: end - start });
    out += HIDDEN;
    at = end;
  }
  return { out: out + text.slice(at), edits };
}

/** How many characters of the text the first `at` characters of its masked text stand for. */
function rawLengthAt(tracked: { readonly edits: ReadonlyArray<MaskEdit> }, at: number): number {
  let raw = at;
  for (const edit of tracked.edits) {
    if (edit.at >= at) break;
    // A run the place falls inside counts whole: the shown part never ends inside one.
    raw += edit.rawLength - edit.length;
    if (edit.at + edit.length > at) raw += edit.at + edit.length - at;
  }
  return raw;
}

/** How much of one line a note or a live line reads: far more than either shows. */
export const NOTE_LINE_READ_MAX_CHARS = 2_000;

/**
 * How much a mask reads. An object, not a number, so `list.map(maskCommandText)` cannot pass
 * an index as the limit.
 */
export interface MaskOptions {
  /** Characters shown; a longer text is cut (`maskWithin`). Default `MASK_INPUT_MAX_CHARS`. */
  readonly max?: number | undefined;
}

/** The longest text one mask shows; a longer one is cut (see `maskWithin`). */
export const MASK_INPUT_MAX_CHARS = 20_000;

/** How far past a cut a mask reads, so a secret the cut lands in is seen whole. */
export const MASK_CUT_MARGIN_CHARS = 512;

/** Endings tried where reading stops: a quote still open there may hold a secret. */
const OPEN_QUOTE_ENDINGS = ['"', "'"] as const;

const isSpace = (code: number) => code === 32 || code === 10 || code === 9 || code === 13;

/** Where `cutWithin` cut: `masked` is `mask` of what it read, shown up to `end`. */
interface MaskCut {
  readonly masked: string;
  readonly end: number;
  /** Where the shown part ends in `mask` of what was read, when not at `end` (a closing's marker). */
  readonly readEnd?: number;
  /** False when nothing of what `mask` gives was left off (a thought's first sentence). */
  readonly cut: boolean;
}

/**
 * `mask(text)`, cut to `max` characters, such that no cut can show a secret. The mask runs
 * first, on the text up to a little past the cut (`MASK_CUT_MARGIN_CHARS`), so a secret the
 * cut lands in is seen whole and hidden; then the masked text is cut. A quoted value longer
 * than that margin is still open where reading stops (`PASSWORD="correct horse…`), and no
 * pattern takes an open quote: so the cut keeps only what masks the same way however that
 * quote would end, which cuts back to before a secret's quote. The word the cut lands in goes
 * too, and the text ends in "…". Costs three masks of `max` plus the margin, and only for a
 * text longer than `max`.
 *
 * Every cut of text that a mask then reads goes through here: a cut made before masking
 * (review of 5d5189a49a8a) left `{"password": "correct horse…` with an open quote that no
 * pattern matched, so it showed.
 *
 * Whether the last word is whole is read on the masked text, never on the raw text past
 * reading (review of 96f7c6884cd0): a mask that keeps far less than it reads (a thought's
 * first sentence, a work row's first 4,000 characters) gave "I will check the…". When the
 * mask gives the same however reading ends, its text owes nothing to the cut, and it is
 * shown as it is.
 */
function cutWithin(
  text: string,
  max: number,
  mask: (window: string) => string,
  fragment = false,
): MaskCut {
  const whole = text.length <= max;
  if (whole && !fragment) {
    const masked = mask(text);
    return { masked, end: masked.length, cut: false };
  }
  const window = whole ? text : text.slice(0, max + MASK_CUT_MARGIN_CHARS);
  const masked = mask(window);
  const closings = OPEN_QUOTE_ENDINGS.map((ending) => mask(window + ending));
  if (masked.length <= max && closings.every((closed) => closed === masked)) {
    return { masked, end: masked.length, cut: false };
  }
  let same = whole ? masked.length : Math.min(Math.max(0, max - 1), masked.length);
  for (const closed of closings) {
    let at = 0;
    while (at < same && masked.charCodeAt(at) === closed.charCodeAt(at)) at += 1;
    same = at;
  }
  // A line that masks the same however a quote it leaves open would end is whole.
  if (whole && same === masked.length) return { masked, end: masked.length, cut: false };
  // Where one ending hides a run that the others show (MSG="<25 KB of prose>: closed, the
  // whole assignment is one hidden run), the cut shows that run's marker after the text all
  // of them share: it shows nothing any of them hides. Before 1.67.74 it showed only "…".
  if (
    same + HIDDEN.length < max &&
    [masked, ...closings].some((version) => version.startsWith(HIDDEN, same))
  ) {
    const shown = `${masked.slice(0, same)}${HIDDEN}`;
    return { masked: shown, end: shown.length, readEnd: same, cut: true };
  }
  // The word the cut lands in goes; one that ends right at the cut stays. Inside the masked
  // text that is its next character. At its end it is what a closing appended after it: its
  // own quote means the masked text ran to where reading stopped, and the raw text's next
  // character says whether that was inside a word.
  let next = Number.NaN;
  if (same < masked.length) {
    next = masked.charCodeAt(same);
  } else {
    for (const [index, closed] of closings.entries()) {
      const after = closed.charCodeAt(same);
      if (Number.isNaN(after)) continue;
      const own = after === OPEN_QUOTE_ENDINGS[index]!.charCodeAt(0);
      next = own ? text.charCodeAt(window.length) : after;
      break;
    }
  }
  let end = same;
  if (!Number.isNaN(next) && !isSpace(next)) {
    while (end > 0 && !isSpace(masked.charCodeAt(end - 1))) end -= 1;
  }
  return { masked, end: masked.slice(0, end).trimEnd().length, cut: true };
}

/** `mask(text)`, cut to `max` characters such that no cut can show a secret (`cutWithin`). */
export function maskWithin(text: string, max: number, mask: (window: string) => string): string {
  const { masked, end, cut } = cutWithin(text, max, mask);
  return cut ? `${masked.slice(0, end)}…` : masked;
}

/**
 * `maskWithin` for one line of a longer text (a note's, a live line's): a quote the line
 * leaves open may close on a later line (API_KEY="line1⏎line2"), and no pattern takes an open
 * quote. So the line is read as if cut at its end, and keeps only what masks the same however
 * that quote would end. A line with no open quote, or one that hides nothing, costs two more
 * masks and is shown whole.
 */
export function maskLineWithin(
  line: string,
  max: number,
  mask: (window: string) => string,
): string {
  const { masked, end, cut } = cutWithin(line, max, mask, true);
  return cut ? `${masked.slice(0, end)}…` : masked;
}

/** The marker a hidden run is replaced with. */
export const PROGRESS_NOTE_HIDDEN = HIDDEN;

/** `text` with every credential-looking run replaced by "[hidden]". */
export function hideSecretLikeRuns(text: string, options: MaskOptions = {}): string {
  return maskWithin(text, options.max ?? MASK_INPUT_MAX_CHARS, redact);
}

/**
 * A command or tool input as the phone may show it (the chat's work row, a tool step, an
 * approval card): word for word, except that every credential-looking run is "[hidden]".
 * Paths and hosts stay, so the owner can still read what runs. Text past `options.max`
 * characters is cut (`maskWithin`), so a huge input costs little more than that to mask.
 */
export function maskCommandText(text: string, options: MaskOptions = {}): string {
  return maskWithin(text, options.max ?? MASK_INPUT_MAX_CHARS, redact);
}

/**
 * `maskCommandText`, and how many characters of `text` it left off: everything past what it
 * shows, counted in the text as given (a hidden run counts as long as it was), so an open
 * quote the cut went back before counts too (review of 96f7c6884cd0: a 200,415-character
 * command shown as `echo hi &&…` claimed 415). Costs one more mask, and only when cut.
 */
export function maskCommandTextCut(
  text: string,
  options: MaskOptions = {},
): { readonly text: string; readonly cutChars: number } {
  const max = options.max ?? MASK_INPUT_MAX_CHARS;
  const { masked, end, readEnd, cut } = cutWithin(text, max, redact);
  if (text.length <= max) return { text: masked, cutChars: 0 };
  // A closing's marker counts the run it stands for as left off.
  const shownRaw = rawLengthAt(
    redactTracked(text.slice(0, max + MASK_CUT_MARGIN_CHARS)),
    readEnd ?? end,
  );
  return {
    text: cut ? `${masked.slice(0, end)}…` : masked,
    cutChars: Math.max(0, text.length - shownRaw),
  };
}

function clip(line: string, max: number): string {
  if (line.length <= max) return line;
  return `${line.slice(0, max - 1).trimEnd()}…`;
}

/** One line as a note: plain, redacted, clipped; null when nothing readable is left. */
function noteFromLine(raw: string, max: number): string | null {
  if (FENCE_OR_RULE.test(raw.trim())) return null;
  // A note is one short line: a long line is masked, then cut, never cut and then masked.
  const line = maskLineWithin(raw, NOTE_LINE_READ_MAX_CHARS, (part) => redact(plainLine(part)));
  return line.length > 0 && line !== HIDDEN && line !== "…" ? clip(line, max) : null;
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
