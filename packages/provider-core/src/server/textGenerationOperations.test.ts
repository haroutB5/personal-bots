import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { decodeJsonReply, fromRunner } from "./textGenerationOperations.ts";

const cleanupPromptSentBy = (options?: { readonly enforcesOutputSchema?: boolean }) => {
  let prompt = "";
  const textGeneration = fromRunner(
    "test",
    (request) => {
      prompt = request.prompt;
      return decodeJsonReply(request, "test", '{"transcription":"Hello world."}');
    },
    options,
  );
  return textGeneration
    .generateTranscriptionPostProcessing({
      cwd: "/",
      prompt: "Clean up the transcript.",
      modelSelection: { instanceId: ProviderInstanceId.make("test"), model: "test" },
    })
    .pipe(
      Effect.map(() => prompt),
      Effect.runPromise,
    );
};

describe("generateTranscriptionPostProcessing", () => {
  it("asks prompt-only runners for the JSON reply they decode", async () => {
    expect(await cleanupPromptSentBy()).toContain(
      'Return only a JSON object with a single "transcription"',
    );
  });

  it("does not ask for JSON when the runner enforces the output schema", async () => {
    expect(await cleanupPromptSentBy({ enforcesOutputSchema: true })).toBe(
      "Clean up the transcript.",
    );
  });
});

describe("generateStructured", () => {
  it("is exposed on fromRunner with an absolute cwd", async () => {
    let seenCwd: string | null = null;
    const textGeneration = fromRunner("Stub", (request) => {
      seenCwd = request.cwd;
      return decodeJsonReply(request, "Stub", '{"reply":"ok"}');
    });

    expect(textGeneration.generateStructured).toBeDefined();
    const result = await textGeneration.generateStructured!({
      prompt: "Reply with ok.",
      outputSchema: Schema.Struct({ reply: Schema.String }),
      modelSelection: {
        instanceId: ProviderInstanceId.make("opencode"),
        model: "opencode/big-pickle",
      },
    }).pipe(Effect.runPromise);

    expect(result).toEqual({ reply: "ok" });
    expect(seenCwd !== null && /^([A-Za-z]:[\\/]|\/)/.test(seenCwd)).toBe(true);
  });
});
