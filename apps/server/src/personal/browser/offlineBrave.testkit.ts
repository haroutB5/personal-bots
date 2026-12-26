/**
 * A real Brave in a test talks to its own fixture servers and nothing else. Left alone it also
 * looks for updates, filter lists and variations on the internet, so the test would depend on
 * the network. `MAP *` covers names and plain addresses alike.
 */
export const OFFLINE_BRAVE_ARGS: ReadonlyArray<string> = [
  "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost",
  "--disable-background-networking",
  "--disable-component-update",
];
