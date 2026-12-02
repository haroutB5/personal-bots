import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  FakeLiveSocket,
  createFakeSocket,
  latestSocket,
  resetFakeSockets,
} from "./fakeLiveSocket.test-helper.ts";
import {
  LIVE_ENDPOINTS,
  type LiveToolCall,
  audioRateFromMimeType,
  connectLive,
  isModelUnavailableClose,
  liveSetupMessage,
  liveSocketUrl,
} from "./liveClient.ts";

beforeEach(() => {
  resetFakeSockets();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

const options = (events: Parameters<typeof connectLive>[0]["events"]) => ({
  model: "gemini-4-live",
  voiceName: "Charon",
  token: "pass-123",
  systemInstruction: "You are CTO.",
  context: "Earlier: deploy finished.",
  createSocket: createFakeSocket,
  events,
});

describe("liveSocketUrl", () => {
  it("uses the constrained method and the pass as access_token", () => {
    const url = liveSocketUrl(LIVE_ENDPOINTS[0]!.path, "pass 1+2");
    expect(url).toContain("BidiGenerateContentConstrained");
    expect(url).not.toContain("BidiGenerateContent?");
    expect(url).toContain("access_token=pass%201%2B2");
  });

  it("tries v1beta first, then v1alpha", () => {
    expect(LIVE_ENDPOINTS.map((endpoint) => endpoint.path.slice(0, 7))).toEqual([
      "v1beta.",
      "v1alpha",
    ]);
  });
});

describe("liveSetupMessage", () => {
  it("carries the model, the voice, both transcriptions, Google Search and the five tools", () => {
    const message = liveSetupMessage({
      model: "gemini-4-live",
      voiceName: "Charon",
      systemInstruction: "Speak as the bot.",
      context: "3 messages of context",
    });
    const setup = message.setup as Record<string, unknown>;
    expect(setup.model).toBe("models/gemini-4-live");
    expect(setup.inputAudioTranscription).toEqual({});
    expect(setup.outputAudioTranscription).toEqual({});
    expect(setup.sessionResumption).toEqual({});
    expect(setup.contextWindowCompression).toEqual({ slidingWindow: {} });
    const tools = setup.tools as ReadonlyArray<Record<string, unknown>>;
    // Google's own live Search rides beside the function declarations, so a
    // question about the weather never has to wake the bot.
    expect(tools).toContainEqual({ googleSearch: {} });
    const declarations = tools.find((tool) => "functionDeclarations" in tool) as {
      functionDeclarations: ReadonlyArray<{ name: string; behavior?: string }>;
    };
    expect(declarations.functionDeclarations.map((row) => row.name)).toEqual([
      "lookup_memory",
      "send_to_bot",
      "bot_status",
      "latest_reply",
      "end_call",
    ]);
    // send_to_bot must not block the conversation while the bot works.
    expect(
      declarations.functionDeclarations.find((row) => row.name === "send_to_bot")?.behavior,
    ).toBe("NON_BLOCKING");
    const instruction = setup.systemInstruction as { parts: ReadonlyArray<{ text: string }> };
    expect(instruction.parts[0]!.text).toBe("Speak as the bot.\n\n3 messages of context");
    const config = setup.generationConfig as Record<string, unknown>;
    expect(config.responseModalities).toEqual(["AUDIO"]);
    // Omit thinkingConfig/thinkingLevel so Gemini 4 Live stays in fast default
    // mode and remains compatible with gemini-3.8-live fallback.
    expect(config.thinkingConfig).toBeUndefined();
    expect(config.speechConfig).toEqual({
      voiceConfig: { prebuiltVoiceConfig: { voiceName: "Charon" } },
    });
  });
});

describe("liveSetupMessage without Google Search", () => {
  const withoutSearch = () =>
    liveSetupMessage({
      model: "gemini-4-live",
      voiceName: "Charon",
      systemInstruction: "Speak as the bot.",
      context: "",
      googleSearch: false,
    }).setup as { tools: ReadonlyArray<Record<string, unknown>> };

  it("leaves googleSearch out and declares search_web in its place", () => {
    const setup = withoutSearch();
    expect(setup.tools.some((tool) => "googleSearch" in tool)).toBe(false);
    const declarations = setup.tools.find((tool) => "functionDeclarations" in tool) as {
      functionDeclarations: ReadonlyArray<{
        name: string;
        parameters?: { required?: ReadonlyArray<string> };
      }>;
    };
    expect(declarations.functionDeclarations.map((row) => row.name)).toEqual([
      "lookup_memory",
      "search_web",
      "send_to_bot",
      "bot_status",
      "latest_reply",
      "end_call",
    ]);
    expect(
      declarations.functionDeclarations.find((row) => row.name === "search_web")?.parameters
        ?.required,
    ).toEqual(["query"]);
  });

  it("keeps Google Search, and no search_web, by default", () => {
    const setup = liveSetupMessage({
      model: "gemini-4-live",
      voiceName: "Charon",
      systemInstruction: "",
      context: "",
    }).setup as { tools: ReadonlyArray<Record<string, unknown>> };
    expect(setup.tools).toContainEqual({ googleSearch: {} });
    expect(JSON.stringify(setup.tools)).not.toContain("search_web");
  });

  it("sends the setup the option asked for", () => {
    connectLive({ ...options({}), googleSearch: false });
    const socket = latestSocket();
    socket.open();
    const sent = socket.sentOf("setup")[0]!.setup as {
      tools: ReadonlyArray<Record<string, unknown>>;
    };
    expect(sent.tools.some((tool) => "googleSearch" in tool)).toBe(false);
    expect(JSON.stringify(sent.tools)).toContain("search_web");
  });
});

describe("connectLive", () => {
  it("sends the setup once the socket opens and reports setupComplete", () => {
    const onSetupComplete = vi.fn();
    const client = connectLive(options({ onSetupComplete }));
    const socket = latestSocket();
    expect(socket.url).toContain("access_token=pass-123");
    socket.open();
    expect(socket.sentOf("setup")).toHaveLength(1);
    expect(client.ready).toBe(false);
    socket.setupComplete();
    expect(client.ready).toBe(true);
    expect(onSetupComplete).toHaveBeenCalledWith({ sessionId: "sess-1" });
  });

  it("passes captions, audio and interruptions through", () => {
    const onCaption = vi.fn();
    const onAudio = vi.fn();
    const onInterrupted = vi.fn();
    const onGenerationComplete = vi.fn();
    connectLive(options({ onCaption, onAudio, onInterrupted, onGenerationComplete }));
    const socket = latestSocket();
    socket.open();
    socket.setupComplete();
    socket.receive({
      serverContent: {
        modelTurn: {
          parts: [
            { inlineData: { data: "AAAA", mimeType: "audio/pcm;rate=24000" } },
            { text: "Sure." },
          ],
        },
        inputTranscription: { text: "call the team", finished: true },
        outputTranscription: { text: "On it." },
        interrupted: true,
        generationComplete: true,
      },
    });
    expect(onAudio).toHaveBeenCalledWith({ base64: "AAAA", rate: 24_000 });
    expect(onCaption).toHaveBeenCalledWith({
      who: "you",
      text: "call the team",
      finished: true,
      source: "input",
    });
    expect(onCaption).toHaveBeenCalledWith({
      who: "voice",
      text: "On it.",
      finished: false,
      source: "output",
    });
    // The model's own text part is a different stream: tagged so it never
    // joins the output transcription of the same speech.
    expect(onCaption).toHaveBeenCalledWith({
      who: "voice",
      text: "Sure.",
      finished: false,
      source: "model",
    });
    expect(onInterrupted).toHaveBeenCalled();
    expect(onGenerationComplete).toHaveBeenCalled();
  });

  it("ignores modelTurn parts marked thought: true so internal reasoning never reaches captions", () => {
    const onCaption = vi.fn();
    const onAudio = vi.fn();
    connectLive(options({ onCaption, onAudio }));
    const socket = latestSocket();
    socket.open();
    socket.setupComplete();
    socket.receive({
      serverContent: {
        modelTurn: {
          parts: [
            { thought: true, text: "Internal reasoning: check user intent first." },
            { inlineData: { data: "BBBB", mimeType: "audio/pcm;rate=24000" } },
            { text: "Hello there." },
          ],
        },
      },
    });
    expect(onAudio).toHaveBeenCalledWith({ base64: "BBBB", rate: 24_000 });
    expect(onCaption).toHaveBeenCalledTimes(1);
    expect(onCaption).toHaveBeenCalledWith({
      who: "voice",
      text: "Hello there.",
      finished: false,
      source: "model",
    });
  });

  it("hands tool calls to the caller with their args", () => {
    const calls: LiveToolCall[] = [];
    connectLive(options({ onToolCall: (call) => calls.push(call) }));
    const socket = latestSocket();
    socket.open();
    socket.setupComplete();
    socket.receive({
      toolCall: {
        functionCalls: [{ id: "tc-1", name: "send_to_bot", args: { text: "Deploy matchday" } }],
      },
    });
    expect(calls).toEqual([{ id: "tc-1", name: "send_to_bot", args: { text: "Deploy matchday" } }]);
  });

  it("reports a memory lookup like any other tool call", () => {
    const calls: LiveToolCall[] = [];
    connectLive(options({ onToolCall: (call) => calls.push(call) }));
    const socket = latestSocket();
    socket.open();
    socket.setupComplete();
    socket.receive({
      toolCall: {
        functionCalls: [{ id: "m-1", name: "lookup_memory", args: { query: "weather" } }],
      },
    });
    expect(calls[0]?.name).toBe("lookup_memory");
  });

  it("says when Google's own Search grounded an answer, and survives odd shapes", () => {
    const onGrounding = vi.fn();
    connectLive(options({ onGrounding }));
    const socket = latestSocket();
    socket.open();
    socket.setupComplete();
    // A shape this build does not know must not throw.
    socket.receive({ serverContent: { groundingMetadata: { retrievalQueries: [{ x: 1 }] } } });
    expect(onGrounding).toHaveBeenCalledWith({ queries: [] });
    socket.receive({
      serverContent: { groundingMetadata: { webSearchQueries: ["weather in Croydon"] } },
    });
    expect(onGrounding).toHaveBeenLastCalledWith({ queries: ["weather in Croydon"] });
  });

  it("answers a tool call with the scheduling hint Gemini needs", () => {
    const client = connectLive(options({}));
    const socket = latestSocket();
    socket.open();
    socket.setupComplete();
    client.respondToTool({
      id: "tc-1",
      name: "send_to_bot",
      response: { ok: true },
      scheduling: "WHEN_IDLE",
    });
    expect(socket.sentOf("toolResponse")).toEqual([
      {
        toolResponse: {
          functionResponses: [
            { id: "tc-1", name: "send_to_bot", response: { ok: true }, scheduling: "WHEN_IDLE" },
          ],
        },
      },
    ]);
  });

  it("says one line the client chose, only once the session is live", () => {
    const client = connectLive(options({}));
    const socket = latestSocket();
    socket.open();
    // Before setupComplete the session cannot take a turn.
    client.speak("Still there?");
    expect(socket.sentOf("clientContent")).toHaveLength(0);
    socket.setupComplete();
    client.speak("Still there?");
    client.speak("   ");
    expect(socket.sentOf("clientContent")).toEqual([
      {
        clientContent: {
          turns: [{ role: "user", parts: [{ text: "Still there?" }] }],
          turnComplete: true,
        },
      },
    ]);
  });

  it("keeps the newest resumable handle, ignores non-resumable updates, and reports goAway timeLeft", () => {
    const onGoAway = vi.fn();
    const client = connectLive(options({ onGoAway }));
    latestSocket().open();
    latestSocket().setupComplete();
    latestSocket().receive({ sessionResumptionUpdate: { newHandle: "h-2" } });
    expect(client.resumeHandle).toBe("h-2");
    latestSocket().receive({
      sessionResumptionUpdate: { newHandle: "h-not-resumable", resumable: false },
    });
    expect(client.resumeHandle).toBe("h-2");
    latestSocket().receive({ goAway: { timeLeft: "45s" } });
    expect(onGoAway).toHaveBeenCalledWith({ handle: "h-2", timeLeft: "45s" });
  });

  it("reports a refused pass (1007) instead of retrying endpoints", () => {
    const onClosed = vi.fn();
    connectLive(options({ onClosed }));
    const socket = latestSocket();
    socket.open();
    socket.close(1007, "Missing or malformed auth token");
    expect(onClosed).toHaveBeenCalledWith({
      code: 1007,
      reason: "Missing or malformed auth token",
      refused: true,
      quota: false,
    });
    expect(FakeLiveSocket.instances).toHaveLength(1);
  });

  it("treats a spent key as terminal: one socket, no second endpoint or model", () => {
    const onClosed = vi.fn();
    connectLive({ ...options({ onClosed }), fallbackModel: "gemini-3.8-live" });
    const socket = latestSocket();
    socket.open();
    // What the live free-tier key really answers (15 Oct 2026). Retrying would
    // spend a single-use pass on an endpoint that answers the same thing.
    socket.close(
      1011,
      "You exceeded your current quota, please check your plan and billing details.",
    );
    expect(onClosed).toHaveBeenCalledWith({
      code: 1011,
      reason: "You exceeded your current quota, please check your plan and billing details.",
      refused: false,
      quota: true,
    });
    expect(FakeLiveSocket.instances).toHaveLength(1);
  });

  it("tries the other API version when the constrained method is not there", () => {
    const onClosed = vi.fn();
    connectLive(options({ onClosed }));
    const first = latestSocket();
    first.open();
    first.close(1008, "Method doesn't allow unregistered callers");
    // A 1008 is a refusal, so it is reported rather than retried.
    expect(onClosed).toHaveBeenCalledWith({
      code: 1008,
      reason: "Method doesn't allow unregistered callers",
      refused: true,
      quota: false,
    });
  });

  it("falls back to fallbackModel when the primary model is refused before any socket opens", () => {
    const onClosed = vi.fn();
    const onSetupComplete = vi.fn();
    connectLive({
      ...options({ onClosed, onSetupComplete }),
      model: "gemini-4-live",
      fallbackModel: "gemini-3.8-live",
    });
    // Neither socket opened, so the single-use pass was never presented.
    latestSocket().close(1008, "models/gemini-4-live is not found for API version v1beta");
    const second = latestSocket();
    expect(second.url).toContain("v1alpha");
    second.close(1008, "models/gemini-4-live is not found for API version v1alpha");
    const third = latestSocket();
    expect(third.url).toContain("v1beta");
    third.open();
    expect((third.sentOf("setup")[0]!.setup as { model: string }).model).toBe(
      "models/gemini-3.8-live",
    );
    third.setupComplete();
    expect(onSetupComplete).toHaveBeenCalledOnce();
    expect(onClosed).not.toHaveBeenCalled();
  });

  it("hands a model-unavailable 1008 on an opened socket back to the caller (the pass is spent)", () => {
    const onClosed = vi.fn();
    connectLive({
      ...options({ onClosed }),
      model: "gemini-4-live",
      fallbackModel: "gemini-3.8-live",
    });
    const first = latestSocket();
    first.open();
    expect((first.sentOf("setup")[0]!.setup as { model: string }).model).toBe(
      "models/gemini-4-live",
    );
    const reason =
      "models/gemini-4-live is not found for API version v1beta, or is not supported for bidiGenerateContent.";
    first.close(1008, reason);
    // No second socket on the same uses:1 token: the caller mints a fresh one.
    expect(FakeLiveSocket.instances).toHaveLength(1);
    expect(onClosed).toHaveBeenCalledWith({
      code: 1008,
      reason,
      refused: false,
      quota: false,
      modelUnavailable: true,
    });
  });

  it("does not mark an auth 1008 on an opened socket as model-unavailable", () => {
    const onClosed = vi.fn();
    connectLive({ ...options({ onClosed }), fallbackModel: "gemini-3.8-live" });
    latestSocket().open();
    latestSocket().close(1008, "Method doesn't allow unregistered callers");
    expect(onClosed).toHaveBeenCalledWith(expect.objectContaining({ refused: true, quota: false }));
    expect(onClosed.mock.calls[0]![0].modelUnavailable).toBeUndefined();
  });

  it("retries the next endpoint when the socket closes before setup", () => {
    const onClosed = vi.fn();
    connectLive(options({ onClosed }));
    latestSocket().close(1006, "");
    expect(onClosed).not.toHaveBeenCalled();
    expect(FakeLiveSocket.instances).toHaveLength(2);
    expect(latestSocket().url).toContain("v1alpha");
  });

  it("sends audio only once the session is ready, as 16 kHz PCM", () => {
    const client = connectLive(options({}));
    const socket = latestSocket();
    socket.open();
    const pcm = new Int16Array([1, 2, 3, 4]).buffer;
    client.sendAudio(pcm);
    expect(socket.sentOf("realtimeInput")).toHaveLength(0);
    socket.setupComplete();
    client.sendAudio(pcm);
    const frame = socket.sentOf("realtimeInput")[0] as {
      realtimeInput: { audio: { data: string; mimeType: string } };
    };
    expect(frame.realtimeInput.audio.mimeType).toBe("audio/pcm;rate=16000");
    expect(frame.realtimeInput.audio.data.length).toBeGreaterThan(0);
  });

  it("sends pre-encoded base64 audio and audioStreamEnd only once ready", () => {
    const client = connectLive(options({}));
    const socket = latestSocket();
    socket.open();
    client.sendAudioBase64("AQIDBA==");
    client.sendAudioStreamEnd();
    expect(socket.sentOf("realtimeInput")).toHaveLength(0);
    socket.setupComplete();
    client.sendAudioBase64("");
    client.sendAudioBase64("AQIDBA==");
    client.sendAudioStreamEnd();
    expect(socket.sentOf("realtimeInput")).toEqual([
      { realtimeInput: { audio: { data: "AQIDBA==", mimeType: "audio/pcm;rate=16000" } } },
      { realtimeInput: { audioStreamEnd: true } },
    ]);
  });

  it("a user Stop is not reported as a drop", () => {
    const onClosed = vi.fn();
    const client = connectLive(options({ onClosed }));
    const socket = latestSocket();
    socket.open();
    socket.setupComplete();
    client.stop();
    expect(onClosed).not.toHaveBeenCalled();
    expect(client.ready).toBe(false);
  });
});

describe("audioRateFromMimeType", () => {
  it("reads the rate out of the part, and defaults to 24 kHz", () => {
    expect(audioRateFromMimeType("audio/pcm;rate=16000")).toBe(16_000);
    expect(audioRateFromMimeType("audio/pcm")).toBe(24_000);
    expect(audioRateFromMimeType(undefined)).toBe(24_000);
  });
});

describe("isModelUnavailableClose", () => {
  it("distinguishes model-not-found 1008 closes from auth, policy and quota closes", () => {
    expect(
      isModelUnavailableClose(
        1008,
        "models/gemini-4-live is not found for API version v1main, or is not supported for bidiGenerateContent.",
      ),
    ).toBe(true);
    expect(isModelUnavailableClose(1008, "Requested entity was not found.")).toBe(true);
    expect(isModelUnavailableClose(1008, "Method doesn't allow unregistered callers")).toBe(false);
    expect(isModelUnavailableClose(1008, "API key not valid")).toBe(false);
    expect(isModelUnavailableClose(1008, "Permission denied")).toBe(false);
    expect(isModelUnavailableClose(1007, "models/gemini-4-live is not found")).toBe(false);
    expect(isModelUnavailableClose(1011, "You exceeded your current quota")).toBe(false);
  });
});
