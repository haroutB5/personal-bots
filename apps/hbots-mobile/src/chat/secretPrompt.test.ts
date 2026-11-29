import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { alert } = vi.hoisted(() => ({ alert: vi.fn() }));
vi.mock("react-native", () => ({ Alert: { alert } }));

import { askAboutSecret, makeSecretCheck, withoutSecrets, type SecretChoice } from "./secretPrompt";

interface AlertButton {
  readonly text: string;
  readonly style?: string;
  readonly onPress: () => void;
}

beforeEach(() => {
  alert.mockReset();
});

describe("askAboutSecret", () => {
  it("asks in the owner's words, with the secure form as the main button", async () => {
    const asked = askAboutSecret("password");
    const [title, message, buttons, options] = alert.mock.calls[0] as [
      string,
      string,
      ReadonlyArray<AlertButton>,
      { cancelable: boolean; onDismiss: () => void },
    ];
    expect(title).toBe("This looks like a password");
    expect(message).toBe("Send it securely instead?");
    expect(buttons.map((button) => button.text)).toEqual([
      "Send anyway",
      "Remove it",
      "Use secure form",
    ]);
    expect(options.cancelable).toBe(true);
    buttons[2]?.onPress();
    expect(await asked).toBe("secure");
  });

  it("answers null when the question is dismissed", async () => {
    const asked = askAboutSecret("key");
    const options = alert.mock.calls[0]?.[3] as { onDismiss: () => void };
    expect(alert.mock.calls[0]?.[0]).toBe("This looks like a secret key");
    options.onDismiss();
    expect(await asked).toBeNull();
  });
});

describe("makeSecretCheck", () => {
  const fakeAsk = () => {
    const asked: Array<string> = [];
    let answer: (choice: SecretChoice | null) => void = () => undefined;
    const ask = (kind: string) => {
      asked.push(kind);
      return new Promise<SecretChoice | null>((resolve) => {
        answer = resolve;
      });
    };
    return { ask, asked, answer: (choice: SecretChoice | null) => answer(choice) };
  };

  it("sends a message with no secret without asking", async () => {
    const { ask, asked } = fakeAsk();
    expect(await makeSecretCheck(ask)("hello there")).toEqual({ kind: "send" });
    expect(asked).toEqual([]);
  });

  it("turns each answer into what the composer does", async () => {
    const { ask, answer } = fakeAsk();
    const check = makeSecretCheck(ask);
    const secure = check("my password is Hunt3r22");
    answer("secure");
    expect(await secure).toEqual({ kind: "remove", secure: "password" });
    const remove = check("token ghp_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8");
    answer("remove");
    expect(await remove).toEqual({ kind: "remove", secure: null });
    const dismissed = check("my password is Hunt3r22");
    answer(null);
    expect(await dismissed).toEqual({ kind: "hold" });
  });

  it("asks once while the question is open, and not again for text sent anyway", async () => {
    const { ask, asked, answer } = fakeAsk();
    const check = makeSecretCheck(ask);
    const first = check("my password is Hunt3r22");
    expect(await check("my password is Hunt3r22")).toEqual({ kind: "hold" });
    answer("send");
    expect(await first).toEqual({ kind: "send" });
    expect(await check("my password is Hunt3r22")).toEqual({ kind: "send" });
    expect(asked).toEqual(["password"]);
    // Changed text is asked about again.
    const changed = check("my password is Hunt3r23");
    expect(asked).toHaveLength(2);
    answer("remove");
    await changed;
  });

  it("asks again after a failed question", async () => {
    let calls = 0;
    const check = makeSecretCheck(async () => {
      calls += 1;
      if (calls === 1) throw new Error("no window");
      return "remove";
    });
    await expect(check("my password is Hunt3r22")).rejects.toThrow("no window");
    expect(await check("my password is Hunt3r22")).toEqual({ kind: "remove", secure: null });
  });
});

describe("withoutSecrets", () => {
  it("takes the secret out of the draft, and leaves a clean draft alone", () => {
    expect(withoutSecrets("my password is Hunt3r22 for the box")).toBe(
      "my password is for the box",
    );
    expect(withoutSecrets("see you soon")).toBe("see you soon");
  });
});
