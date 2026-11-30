import {
  NOTE_LINE_READ_MAX_CHARS,
  PROGRESS_NOTE_HIDDEN,
  capMaskInput,
  hideSecretLikeRuns,
  plainLine,
} from "./personalProgressNote.ts";

/**
 * The live status line of a working bot: what it is doing right now, as one short line
 * ("Running: build APK") on the Tasks rows, the Work tab and the chat header. Shared by the
 * server (the task feed) and the client (the open chat), so both say the same thing.
 *
 * Built only from a tool step's short description (Claude's Bash `description`), its title
 * and its tool name: never from a command, its arguments or its output. Links are cut to
 * their host, paths to their last part, email addresses and credential-looking runs are
 * hidden, and then the line is clipped.
 */

export const PERSONAL_LIVE_STATUS_MAX_CHARS = 80;

/** The fields of a turn item the line reads. */
export interface LiveStatusStep {
  readonly type: string;
  readonly title?: string | null | undefined;
  readonly description?: string | null | undefined;
  readonly toolName?: string | null | undefined;
}

/** Turn item types the line describes while they are unfinished (pending, running, waiting). */
export const LIVE_STATUS_STEP_TYPES: ReadonlyArray<string> = [
  "command_execution",
  "dynamic_tool",
  "subagent",
  "approval_request",
  "user_input_request",
];

const LINK = /\b[a-z][a-z0-9+.-]*:\/\/([^\s/?#'"`<>]+)[^\s'"`<>]*/gi;
const EMAIL = /\b[\w.+-]+@[\w-]+(?:\.[\w-]+)+\b/g;
/** A run without spaces or quotes that holds a slash or backslash. */
const PATH_LIKE = /[^\s'"`<>]*[\\/][^\s'"`<>]*/g;

/** A link reads as its host, without any user or password in front of it. */
function linkHost(_link: string, authority: string): string {
  const host = authority.slice(authority.lastIndexOf("@") + 1);
  return host.length > 0 ? host : PROGRESS_NOTE_HIDDEN;
}

/**
 * An absolute, home or relative (`./`, `../`) path, a drive path, or any run with two or
 * more separators, reads as its last part. "CI/CD" and "and/or" stay as they are.
 */
function pathTail(run: string): string {
  const separators = run.match(/[\\/]/g)?.length ?? 0;
  const anchored = /^(?:[\\/]|~|\.{1,2}[\\/]|[A-Za-z]:[\\/])/.test(run);
  if (!anchored && separators < 2) return run;
  const parts = run.split(/[\\/]+/).filter((part) => part.length > 0);
  return parts.at(-1) ?? run;
}

function clip(line: string, max: number): string {
  if (line.length <= max) return line;
  return `${line.slice(0, Math.max(1, max - 1)).trimEnd()}…`;
}

/**
 * One piece of a line, made safe to show: its first readable line, plain, with links,
 * addresses, paths and secrets reduced, clipped to `max`. Null when nothing is left.
 */
export function liveStatusText(
  raw: string | null | undefined,
  max: number = PERSONAL_LIVE_STATUS_MAX_CHARS,
): string | null {
  if (typeof raw !== "string") return null;
  for (const candidate of raw.split(/\r?\n/)) {
    const reduced = hideSecretLikeRuns(
      plainLine(capMaskInput(candidate, NOTE_LINE_READ_MAX_CHARS))
        .replace(LINK, linkHost)
        .replace(EMAIL, PROGRESS_NOTE_HIDDEN)
        .replace(PATH_LIKE, pathTail),
    ).trim();
    if (reduced.length === 0 || reduced === PROGRESS_NOTE_HIDDEN) continue;
    return clip(reduced, max);
  }
  return null;
}

/** `mcp__t3-code__update_work_record` reads as "update work record". */
function toolNameWords(name: string | null | undefined): string | null {
  if (typeof name !== "string") return null;
  const trimmed = name.trim();
  const bare = trimmed.startsWith("mcp__") ? trimmed.split("__").slice(2).join("__") : trimmed;
  const words = (bare || trimmed).replace(/[_-]+/g, " ").trim();
  return words.length > 0 ? words : null;
}

const RUNNING = "Running: ";

/**
 * The line for the step a bot is in, or null when the step is not a tool step. A command
 * without a description (Codex gives none) reads "Running a command".
 */
export function liveStatusLine(
  step: LiveStatusStep,
  max: number = PERSONAL_LIVE_STATUS_MAX_CHARS,
): string | null {
  const room = max - RUNNING.length;
  const running = (text: string | null, fallback: string) =>
    text === null ? fallback : `${RUNNING}${text}`;
  switch (step.type) {
    case "command_execution":
      return running(liveStatusText(step.description, room), "Running a command");
    case "subagent":
      return running(liveStatusText(step.title, room), "Running a subagent");
    case "dynamic_tool":
      return running(
        liveStatusText(step.title, room) ?? liveStatusText(toolNameWords(step.toolName), room),
        "Using a tool",
      );
    case "user_input_request":
      return "Waiting for your answer";
    case "approval_request":
      return "Waiting for your approval";
    default:
      return null;
  }
}

/**
 * The live line before a reply has any text: the bot is working on its answer and has said
 * nothing yet (or is past its last in-between line).
 */
export const WRITING_REPLY_LINE = "Writing reply…";

/** Turn items that are a tool step: a reply's final answer is the text after the last one. */
export const REPLY_TOOL_STEP_TYPES: ReadonlyArray<string> = [
  "command_execution",
  "dynamic_tool",
  "file_change",
  "file_search",
  "web_search",
  "subagent",
];

/**
 * Bookkeeping tools: steps that show the owner nothing (a note, a memory, a ping, a to-do list).
 * One of these after the answer ("Here is the fix… [update_work_record] Saved.") does not end
 * the answer: the answer starts after the last step that is not one of these. Bare names; a
 * provider's `mcp__server__name` or `server.name` form and any case or `_`/`-` spelling match.
 */
export const REPLY_BOOKKEEPING_TOOLS: ReadonlyArray<string> = [
  "update_work_record",
  "save_memory",
  "forget_memory",
  "update_project",
  "notify_user",
  "cast_vote",
  "todo_write",
  "update_plan",
];

const normalToolName = (name: string): string => name.toLowerCase().replaceAll(/[\s_-]/gu, "");

const BOOKKEEPING_NAMES: ReadonlySet<string> = new Set(REPLY_BOOKKEEPING_TOOLS.map(normalToolName));

/** True for a tool in `REPLY_BOOKKEEPING_TOOLS`, by its bare name. */
export function isReplyBookkeepingTool(toolName: string | null | undefined): boolean {
  if (typeof toolName !== "string") return false;
  const trimmed = toolName.trim();
  const bare = trimmed.startsWith("mcp__")
    ? trimmed.split("__").slice(2).join("__")
    : /^[a-z0-9_-]+\.[a-z0-9_]+$/iu.test(trimmed)
      ? trimmed.slice(trimmed.indexOf(".") + 1)
      : trimmed;
  return BOOKKEEPING_NAMES.has(normalToolName(bare));
}

/** Turn items that wait on the owner: the text before one shows with its card. */
export const REPLY_OWNER_WAIT_TYPES: ReadonlyArray<string> = [
  "approval_request",
  "user_input_request",
  "secret_request",
  "link_request",
];

/** What the reply line reads, gathered from the live run (the server's query or the phone's projection). */
export interface LiveReplyState {
  /** The newest finished assistant text of the run, if any. */
  readonly text: string | null;
  /** A tool step after that text has finished, so the text no longer says what the bot is doing. */
  readonly toolSettledAfterText: boolean;
  /** The run's newest unfinished step, as for `liveStatusLine`. */
  readonly step: LiveStatusStep | null;
}

/**
 * The live line while replies arrive in one go ("Show replies as they're written" off): the
 * bot's in-between line ("Let me check the logs…") takes the place of the bubble it would have
 * been. A question or approval it waits on comes first; an in-between line holds until a tool
 * after it finishes; then the step being run ("Running: build APK"); else "Writing reply…".
 * Redacted and clipped like every live line.
 */
export function liveReplyLine(
  state: LiveReplyState,
  max: number = PERSONAL_LIVE_STATUS_MAX_CHARS,
): string {
  const step = state.step === null ? null : liveStatusLine(state.step, max);
  if (step !== null && REPLY_OWNER_WAIT_TYPES.includes(state.step?.type ?? "")) return step;
  if (!state.toolSettledAfterText) {
    const said = liveStatusText(state.text, max);
    if (said !== null) return said;
  }
  return step ?? WRITING_REPLY_LINE;
}
