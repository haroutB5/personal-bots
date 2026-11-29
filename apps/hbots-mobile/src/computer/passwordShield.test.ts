import { describe, expect, it } from "vite-plus/test";

import { createPasswordShield } from "./passwordShield";

const counter = () => {
  let holders = 0;
  return {
    hold: () => {
      holders += 1;
      let held = true;
      return () => {
        if (!held) return;
        held = false;
        holders -= 1;
      };
    },
    holders: () => holders,
  };
};

describe("the live view's password shield", () => {
  it("holds the secure flag as soon as the password field gets focus", () => {
    const flag = counter();
    const shield = createPasswordShield(flag.hold);
    shield.focus("text");
    expect(flag.holders()).toBe(0);
    shield.focus("password");
    expect(flag.holders()).toBe(1);
    expect(shield.held()).toBe(true);
  });

  it("holds once however often the field is focused, and lets go once", () => {
    const flag = counter();
    const shield = createPasswordShield(flag.hold);
    shield.focus("password");
    shield.focus("password");
    expect(flag.holders()).toBe(1);
    shield.end();
    shield.end();
    expect(flag.holders()).toBe(0);
    expect(shield.held()).toBe(false);
    shield.focus("password");
    expect(flag.holders()).toBe(1);
  });

  it("ending with no hold does nothing", () => {
    const flag = counter();
    const shield = createPasswordShield(flag.hold);
    shield.end();
    expect(flag.holders()).toBe(0);
  });
});
