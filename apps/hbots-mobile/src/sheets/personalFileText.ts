import { TEXT_PREVIEW_MAX_BYTES } from "@hbots/personal-client/files/filesModel";

/**
 * A Files-tab text preview must be in by then, or the sheet says it could not
 * load it (with Download as the way on) instead of spinning on a stuck link.
 * 30 s carries the 512 KB preview about three times over at 400 kbps.
 */
export const PERSONAL_TEXT_TIMEOUT_MS = 30_000;

export type PersonalFileText = { readonly text: string } | "error";

/**
 * The first TEXT_PREVIEW_MAX_BYTES characters of the file at `url`, or "error"
 * (an HTTP error, a dead link, the deadline). Never settles after `signal`
 * aborts: the sheet closed and nothing is waiting.
 */
export function readPersonalFileText(
  url: string,
  signal: AbortSignal,
  fetcher: typeof fetch = fetch,
  timeoutMs: number = PERSONAL_TEXT_TIMEOUT_MS,
): Promise<PersonalFileText | null> {
  const controller = new AbortController();
  const stop = () => controller.abort();
  if (signal.aborted) return Promise.resolve(null);
  signal.addEventListener("abort", stop);
  let timer: ReturnType<typeof setTimeout> | undefined;
  // The deadline answers by itself, so it holds even for a fetch that ignores the abort.
  const deadline = new Promise<PersonalFileText>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve("error");
    }, timeoutMs);
  });
  const read = fetcher(url, { signal: controller.signal, cache: "no-store" })
    .then((response) => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response.text();
    })
    .then((text): PersonalFileText => ({ text: text.slice(0, TEXT_PREVIEW_MAX_BYTES) }))
    .catch((): PersonalFileText => "error");
  return Promise.race([read, deadline])
    .then((result) => (signal.aborted ? null : result))
    .finally(() => {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
    });
}
