import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import {
  ANTIGRAVITY_LOGIN_LINK_PROMPT,
  classifyAntigravityLoginFailure,
  findAntigravityLoginLink,
  validateAntigravityLoginAnswer,
} from "./antigravityLogin.ts";

const instanceId = ProviderInstanceId.make("antigravity-login-test");
// The shape `agy acp --login` printed on 1.5.x (probe against a throwaway profile).
const link =
  "https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=agy.apps.googleusercontent.com&code_challenge=abc&code_challenge_method=S256&prompt=consent&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&scope=openid&state=s1";
const printed = `${ANTIGRAVITY_LOGIN_LINK_PROMPT}\n\n  ${link}\n\nThen paste the authorization code, or the full URL of the page you land on, and press Enter:\n`;

describe("antigravityLogin", () => {
  it("reads the Google link only once its line is complete", () => {
    assert.isNull(findAntigravityLoginLink(printed.slice(0, printed.indexOf(link) + 40)));
    const found = findAntigravityLoginLink(printed);
    assert.deepEqual(found, {
      authorizationUrl: link,
      redirectUri: "https://antigravity.google/oauth-callback",
      state: "s1",
    });
  });

  it("ignores a link that is not a Google sign-in for Antigravity", () => {
    for (const other of [
      link.replace("accounts.google.com", "accounts.example.com"),
      link.replace("antigravity.google", "evil.example"),
      link.replace("response_type=code", "response_type=token"),
      link.replace("&state=s1", ""),
    ]) {
      assert.isNull(
        findAntigravityLoginLink(`${ANTIGRAVITY_LOGIN_LINK_PROMPT}\n${other}\n`),
        other,
      );
    }
    assert.isNull(findAntigravityLoginLink(`${link}\n`));
  });

  it.effect("takes a bare code, or this sign-in's landing address with or without its state", () =>
    Effect.gen(function* () {
      const found = findAntigravityLoginLink(printed)!;
      assert.equal(
        yield* validateAntigravityLoginAnswer(instanceId, found, " 4/0AbCdEfGhIjKl \n"),
        "4/0AbCdEfGhIjKl",
      );
      for (const landing of [
        "https://antigravity.google/oauth-callback?state=s1&code=4%2F0Ab",
        "https://antigravity.google/oauth-callback?code=4%2F0Ab",
        "https://antigravity.google/oauth-callback?state=s1&error=access_denied",
      ]) {
        assert.equal(yield* validateAntigravityLoginAnswer(instanceId, found, landing), landing);
      }
      for (const wrong of [
        "https://antigravity.google/oauth-callback?state=s2&code=4%2F0Ab",
        "https://antigravity.google/elsewhere?state=s1&code=4%2F0Ab",
        "https://antigravity.google/oauth-callback?state=s1",
        "http://127.0.0.1:1234/?state=s1&code=x",
        "short",
        "two words here",
        "https://antigravity.google/oauth-callback?state=s1&co\nde=4%2F0Ab",
        "4/0AbCd\tEfGhIjKl",
        link,
      ]) {
        const result = yield* validateAntigravityLoginAnswer(instanceId, found, wrong).pipe(
          Effect.exit,
        );
        assert.isTrue(Exit.isFailure(result), wrong);
      }
    }),
  );

  it("names why a login stopped by the CLI's own words", () => {
    assert.equal(
      classifyAntigravityLoginFailure("login cancelled: no authorization code was entered"),
      "cancelled",
    );
    assert.equal(
      classifyAntigravityLoginFailure("Error: Invalid state parameter"),
      "invalid_state",
    );
    assert.equal(
      classifyAntigravityLoginFailure("OAuth callback error (access_denied): no"),
      "denied",
    );
    assert.equal(
      classifyAntigravityLoginFailure("OAuth callback error (invalid_grant): bad"),
      "callback_error",
    );
    assert.equal(classifyAntigravityLoginFailure("authorization code cannot be empty"), "no_code");
    assert.equal(classifyAntigravityLoginFailure("something else"), "unknown");
  });
});
