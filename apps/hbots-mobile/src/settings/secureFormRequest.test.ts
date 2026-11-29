import * as NodeFS from "node:fs";
import { describe, expect, it } from "vite-plus/test";

const read = (path: string) => NodeFS.readFileSync(new URL(path, import.meta.url), "utf8");

describe('"Use secure form" on a screen already open under the chat', () => {
  const shell = read("../shell/AppShell.tsx");

  it.each([
    ["./PasswordsScreen.tsx", "if (startNew) openNew();"],
    ["./ApiKeysScreen.tsx", "if (startNew) setAdding(true);"],
  ])("%s opens the form on every request, then clears the request", (path, opens) => {
    const source = read(path);
    const start = source.indexOf("if (startNew !== startNewSeen) {");
    expect(start).toBeGreaterThan(-1);
    const block = source.slice(start, start + 200);
    expect(block).toContain("setStartNewSeen(startNew);");
    expect(block).toContain(opens);
    expect(source).toContain("if (startNew) onStartedNew?.();\n  }, [startNew, onStartedNew]);");
  });

  it("the shell clears the route's request once the form opened", () => {
    expect(
      shell.match(/onStartedNew=\{\(\) => navigation\.setParams\(\{ startNew: false \}\)\}/g),
    ).toHaveLength(2);
  });
});
