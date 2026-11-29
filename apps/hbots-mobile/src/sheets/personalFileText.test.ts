import { TEXT_PREVIEW_MAX_BYTES } from "@hbots/personal-client/files/filesModel";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { PERSONAL_TEXT_TIMEOUT_MS, readPersonalFileText } from "./personalFileText";

const URL_A = "https://laptop.example/files/a.txt?sig=x";

afterEach(() => {
  vi.useRealTimers();
});

describe("readPersonalFileText", () => {
  it("reads the file and keeps only the preview's head", async () => {
    const fetcher = vi.fn(() =>
      Promise.resolve(new Response("x".repeat(TEXT_PREVIEW_MAX_BYTES + 10))),
    );

    const result = await readPersonalFileText(URL_A, new AbortController().signal, fetcher);

    expect(result).toEqual({ text: "x".repeat(TEXT_PREVIEW_MAX_BYTES) });
  });

  it("says error on an HTTP error or a dead link", async () => {
    const signal = new AbortController().signal;
    expect(
      await readPersonalFileText(URL_A, signal, () =>
        Promise.resolve(new Response("gone", { status: 410 })),
      ),
    ).toBe("error");
    expect(
      await readPersonalFileText(URL_A, signal, () => Promise.reject(new TypeError("network"))),
    ).toBe("error");
  });

  it("gives up at the deadline on a stuck link and aborts the request", async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    let result: unknown = "pending";
    void readPersonalFileText(URL_A, new AbortController().signal, (_url, init) => {
      signals.push(init!.signal!);
      return new Promise<Response>(() => {});
    }).then((value) => (result = value));

    await vi.advanceTimersByTimeAsync(PERSONAL_TEXT_TIMEOUT_MS - 1);
    expect(result).toBe("pending");
    await vi.advanceTimersByTimeAsync(1);

    expect(result).toBe("error");
    expect(signals[0]!.aborted).toBe(true);
  });

  it("answers nothing once the sheet closed, and aborts the request", async () => {
    const sheet = new AbortController();
    const signals: AbortSignal[] = [];
    const pending = readPersonalFileText(URL_A, sheet.signal, (_url, init) => {
      signals.push(init!.signal!);
      return new Promise<Response>((_resolve, reject) =>
        init!.signal!.addEventListener("abort", () => reject(new Error("aborted"))),
      );
    });

    sheet.abort();

    expect(await pending).toBeNull();
    expect(signals[0]!.aborted).toBe(true);
  });
});
