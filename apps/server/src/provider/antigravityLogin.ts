/**
 * Sign-in through the agy CLI's own `acp --login` (CLI 1.5+): ACP authenticate refuses Google
 * sign-in over "SSH", which the server fakes so each profile keeps its own token file. The child
 * prints a Google link, reads the code or landing address from stdin, and exits 0 when saved.
 */
import { ProviderSetupError, type ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as PlatformError from "effect/PlatformError";
import type * as Stream from "effect/Stream";

export const ANTIGRAVITY_LOGIN_LINK_PROMPT = "Open this link in a browser to log in with Google:";
const MAX_LINK_LENGTH = 8_192;
const MAX_ANSWER_LENGTH = 4_096;
/** Enough to hold the prompt, the link and the reason a login stopped. */
export const ANTIGRAVITY_LOGIN_OUTPUT_LIMIT = 32_768;

export interface AntigravityLoginLink {
  readonly authorizationUrl: string;
  readonly redirectUri: string;
  readonly state: string;
}

/** A running `acp --login` child. Closing its scope stops it. */
export interface AntigravityLoginProcess {
  /** Text the child prints, stdout and stderr together, in the order it arrives. */
  readonly output: Stream.Stream<string, PlatformError.PlatformError>;
  /** Writes one answer line to the child's stdin. */
  readonly answer: (text: string) => Effect.Effect<void, PlatformError.PlatformError>;
  readonly exitCode: Effect.Effect<number, PlatformError.PlatformError>;
}

const LOOPBACK_REDIRECT = /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/[^\s]*$/;

function parseLink(text: string): AntigravityLoginLink | null {
  if (text.length > MAX_LINK_LENGTH) return null;
  let url: URL;
  let redirect: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  const state = url.searchParams.get("state");
  const redirectUri = url.searchParams.get("redirect_uri");
  if (
    url.origin !== "https://accounts.google.com" ||
    (url.pathname !== "/o/oauth2/auth" && url.pathname !== "/o/oauth2/v2/auth") ||
    url.username !== "" ||
    url.password !== "" ||
    url.hash !== "" ||
    url.searchParams.getAll("state").length !== 1 ||
    url.searchParams.getAll("redirect_uri").length !== 1 ||
    url.searchParams.getAll("response_type").length !== 1 ||
    url.searchParams.get("response_type") !== "code" ||
    state === null ||
    state.length === 0 ||
    state.length > 512 ||
    /\s/.test(state) ||
    redirectUri === null
  ) {
    return null;
  }
  try {
    redirect = new URL(redirectUri);
  } catch {
    return null;
  }
  const googleLanding =
    redirect.protocol === "https:" && redirect.hostname === "antigravity.google";
  if (!googleLanding && !LOOPBACK_REDIRECT.test(redirectUri)) return null;
  if (redirect.username !== "" || redirect.password !== "" || redirect.hash !== "") return null;
  return { authorizationUrl: text, redirectUri, state };
}

/**
 * The Google link the login child printed after its prompt, once a line break
 * shows the link is complete. Null until then, or when the link is not Google's.
 */
export function findAntigravityLoginLink(output: string): AntigravityLoginLink | null {
  const prompt = output.indexOf(ANTIGRAVITY_LOGIN_LINK_PROMPT);
  if (prompt === -1) return null;
  const match = /(https:\/\/\S+)\s/.exec(
    output.slice(prompt + ANTIGRAVITY_LOGIN_LINK_PROMPT.length),
  );
  return match?.[1] === undefined ? null : parseLink(match[1]);
}

/** A Google authorization code as the landing page shows it, e.g. `4/0Ab…`. */
const BARE_CODE = /^[A-Za-z0-9/_.~+-]{10,2048}$/;

/**
 * Checks what the owner pasted before it reaches the child: the landing
 * address of this sign-in (its state must match when it carries one), or the
 * bare code. Returns the text to send. The value is never logged.
 */
export const validateAntigravityLoginAnswer = Effect.fn("validateAntigravityLoginAnswer")(
  function* (instanceId: ProviderInstanceId, link: AntigravityLoginLink, pasted: string) {
    const invalid = (detail: string) =>
      new ProviderSetupError({ instanceId, operation: "complete", detail });
    const text = pasted.trim();
    if (text.length > MAX_ANSWER_LENGTH) {
      return yield* invalid("The sign-in response is too long.");
    }
    // One line reaches the CLI as checked: a URL parser drops tabs and line breaks silently.
    if (/[\p{Cc}\u2028\u2029]/u.test(text)) {
      return yield* invalid(
        "Paste the code Google shows, or the whole address of the page you land on.",
      );
    }
    if (!/^[a-z][a-z0-9+.-]*:/i.test(text)) {
      if (!BARE_CODE.test(text)) {
        return yield* invalid(
          "Paste the code Google shows, or the whole address of the page you land on.",
        );
      }
      return text;
    }
    if (!URL.canParse(text)) {
      return yield* invalid(
        "Paste the code Google shows, or the whole address of the page you land on.",
      );
    }
    const landing = new URL(text);
    const expected = new URL(link.redirectUri);
    if (
      landing.origin !== expected.origin ||
      landing.pathname !== expected.pathname ||
      landing.username !== "" ||
      landing.password !== ""
    ) {
      return yield* invalid("This address does not belong to the current sign-in.");
    }
    const states = landing.searchParams.getAll("state");
    if (states.length > 1 || (states.length === 1 && states[0] !== link.state)) {
      return yield* invalid("This address does not belong to the current sign-in.");
    }
    const codes = landing.searchParams.getAll("code");
    const errors = landing.searchParams.getAll("error");
    if (!(
      (codes.length === 1 && Boolean(codes[0]) && errors.length === 0) ||
      (errors.length === 1 && Boolean(errors[0]) && codes.length === 0)
    )) {
      return yield* invalid("The address must contain one Google sign-in response.");
    }
    return text;
  },
);

/**
 * Why a login child stopped, as a fixed word for the server log: its output
 * can hold the link, the code or the account's email, so none of it is logged.
 */
export type AntigravityLoginFailure =
  | "cancelled"
  | "denied"
  | "callback_error"
  | "invalid_state"
  | "no_code"
  | "superseded"
  | "no_link"
  | "unknown";

export function classifyAntigravityLoginFailure(output: string): AntigravityLoginFailure {
  if (/OAuth callback error \(access_denied\)/i.test(output)) return "denied";
  if (/OAuth callback error/i.test(output)) return "callback_error";
  if (/login cancelled/i.test(output)) return "cancelled";
  if (/Invalid state parameter/i.test(output)) return "invalid_state";
  if (
    /no authorization code|missing authorization code|authorization code cannot be empty/i.test(
      output,
    )
  ) {
    return "no_code";
  }
  if (/login superseded/i.test(output)) return "superseded";
  return "unknown";
}

export function antigravityLoginFailureMessage(failure: AntigravityLoginFailure): string {
  switch (failure) {
    case "denied":
      return "Google sign-in was not approved. Start sign-in again.";
    case "invalid_state":
      return "That address belongs to another sign-in. Start sign-in again.";
    case "no_code":
      return "Google sign-in got no code. Start sign-in again and paste the code or the address.";
    case "cancelled":
    case "superseded":
      return "Google sign-in stopped before it finished. Start sign-in again.";
    case "callback_error":
    case "unknown":
      return "Google did not accept that sign-in. Start sign-in again.";
    case "no_link":
      return "Antigravity's sign-in stopped before it showed a Google link. Update Antigravity, then start sign-in again.";
  }
}
