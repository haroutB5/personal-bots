/**
 * The live view's password field shield: FLAG_SECURE from the moment the
 * hidden password input gets focus (the keyboard's key previews are on screen
 * from then), not a render and an effect later. One hold at most; `end` lets
 * it go and may be called any number of times.
 */
export interface PasswordShield {
  readonly focus: (field: string) => void;
  readonly end: () => void;
  readonly held: () => boolean;
}

export function createPasswordShield(hold: () => () => void): PasswordShield {
  let release: (() => void) | null = null;
  return {
    focus: (field) => {
      if (field !== "password" || release !== null) return;
      release = hold();
    },
    end: () => {
      const current = release;
      release = null;
      current?.();
    },
    held: () => release !== null,
  };
}
