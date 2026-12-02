/**
 * Where a link in a chat message goes, and whether a code span names a file.
 * The markdown parser and the server's per-message read grant both use these.
 */

export type FileLinkTarget =
  | { readonly kind: "external"; readonly url: string }
  | { readonly kind: "file"; readonly path: string }
  | { readonly kind: "blocked" };

/**
 * Where a markdown link goes. A file path opens in the file sheet. Only http
 * and https leave the app: other schemes such as tel: or javascript: are shown
 * as plain text, because a bot's reply must not hand them to the system.
 */
export function linkTarget(href: string): FileLinkTarget {
  const trimmed = href.trim();
  if (/^[A-Za-z]:[\\/]/u.test(trimmed)) return { kind: "file", path: trimmed };
  if (/^https?:\/\//iu.test(trimmed)) return { kind: "external", url: trimmed };
  if (trimmed.startsWith("//")) return { kind: "external", url: `https:${trimmed}` };
  if (/^file:\/\//iu.test(trimmed)) {
    let withoutScheme: string;
    try {
      withoutScheme = decodeURIComponent(trimmed.replace(/^file:\/\//iu, ""));
    } catch {
      // A malformed escape refuses this one link, not the whole message.
      return { kind: "blocked" };
    }
    return { kind: "file", path: withoutScheme.replace(/^\/(?=[A-Za-z]:[\\/])/u, "") };
  }
  if (/^[a-z][a-z0-9+.-]*:/iu.test(trimmed)) return { kind: "blocked" };
  return { kind: "file", path: trimmed };
}

/** A code span that names a file rather than code: a path with a separator. */
export function pathLike(text: string): boolean {
  const trimmed = text.trim();
  return (
    trimmed.length > 2 &&
    !trimmed.includes("\n") &&
    /[/\\]/u.test(trimmed) &&
    !/^[a-z]+:\/\//iu.test(trimmed) &&
    linkTarget(trimmed).kind === "file"
  );
}
