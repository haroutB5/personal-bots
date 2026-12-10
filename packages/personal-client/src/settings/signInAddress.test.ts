import { describe, expect, it } from "vite-plus/test";

import { checkPastedAddress, landingOf } from "./signInAddress.ts";

// Antigravity's `acp --login` (CLI 1.5) lands on a web page that shows the code.
const pageLink =
  "https://accounts.google.com/o/oauth2/auth?redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&state=s1";
const loopbackLink =
  "https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=http%3A%2F%2F127.0.0.1%3A51234%2F&response_type=code&state=s1";

describe("checkPastedAddress", () => {
  it("tells a landing page from a loopback sign-in", () => {
    expect(landingOf(pageLink)?.kind).toBe("page");
    expect(landingOf(loopbackLink)?.kind).toBe("loopback");
    expect(landingOf(null)).toBeNull();
  });

  it("takes the bare code or the landing page's address when Google lands on a page", () => {
    expect(checkPastedAddress(" 4/0AbCdEfGhIjKl \n", pageLink)).toEqual({
      ok: true,
      address: "4/0AbCdEfGhIjKl",
    });
    const landing = "https://antigravity.google/oauth-callback?state=s1&code=4%2F0Ab";
    expect(checkPastedAddress(landing, pageLink)).toEqual({ ok: true, address: landing });
  });

  it("explains what is wrong with anything else on a landing-page sign-in", () => {
    expect(checkPastedAddress(pageLink, pageLink)).toMatchObject({ ok: false, kind: "signInPage" });
    expect(
      checkPastedAddress("https://antigravity.google/oauth-callback?error=access_denied", pageLink),
    ).toMatchObject({ ok: false, kind: "denied" });
    expect(
      checkPastedAddress("https://antigravity.google/oauth-callback?state=s1", pageLink),
    ).toMatchObject({ ok: false, kind: "notAnAddress" });
    expect(checkPastedAddress("two words", pageLink)).toMatchObject({
      ok: false,
      kind: "notAnAddress",
    });
    // A URL parser drops tabs and line breaks, so the server would get other text than was checked.
    expect(
      checkPastedAddress(
        "https://antigravity.google/oauth-callback?state=s1&co\nde=4%2F0Ab",
        pageLink,
      ),
    ).toMatchObject({ ok: false, kind: "notAnAddress" });
  });

  it("keeps the loopback rules for a loopback sign-in", () => {
    const address = "http://127.0.0.1:51234/?state=s1&code=abc";
    expect(checkPastedAddress(address, loopbackLink)).toEqual({ ok: true, address });
    expect(checkPastedAddress("http://127.0.0.1:9999/?code=abc", loopbackLink)).toMatchObject({
      ok: false,
      kind: "signInPage",
    });
    expect(checkPastedAddress("4/0AbCdEfGhIjKl", loopbackLink)).toMatchObject({
      ok: false,
      kind: "notAnAddress",
    });
  });
});
