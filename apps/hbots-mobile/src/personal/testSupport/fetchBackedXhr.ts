/**
 * The phone's XMLHttpRequest (stallRequest.ts), played over the global fetch for tests on node,
 * which has none: tests stub fetch or run a local server. Headers count as the first thing to
 * arrive, then the body arrives at once.
 */
export class FetchBackedXhr {
  static made: Array<FetchBackedXhr> = [];
  status = 0;
  response: Blob | null = null;
  responseType = "";
  readonly headers: Record<string, string> = {};
  onreadystatechange: (() => void) | null = null;
  onprogress: (() => void) | null = null;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  ontimeout: (() => void) | null = null;
  onabort: (() => void) | null = null;
  url = "";
  aborted = false;
  readonly #controller = new AbortController();

  constructor() {
    FetchBackedXhr.made.push(this);
  }

  open(_method: string, url: string): void {
    this.url = url;
  }

  setRequestHeader(name: string, value: string): void {
    this.headers[name] = value;
  }

  abort(): void {
    this.aborted = true;
    this.#controller.abort();
    this.onabort?.();
  }

  send(): void {
    void (async () => {
      try {
        const response = await fetch(new URL(this.url), {
          headers: this.headers,
          signal: this.#controller.signal,
        });
        this.status = response.status;
        this.onreadystatechange?.();
        this.response = await response.blob();
        this.onload?.();
      } catch {
        if (!this.aborted) this.onerror?.();
      }
    })();
  }
}
