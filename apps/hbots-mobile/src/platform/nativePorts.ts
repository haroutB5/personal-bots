import * as Crypto from "expo-crypto";
import { Directory, File, Paths } from "expo-file-system";
import * as SecureStore from "expo-secure-store";
import { Alert, AppState, InteractionManager } from "react-native";

import { wipeNativeLauncher } from "../launcher/nativeLauncher";
import { wipeNativeNotifications } from "../notifications/nativeNotify";
import { OUTGOING_INDEX_KEY, parseOutgoingIndex } from "../chat/composerSendModel";
import { CHAT_SYNC_TIMES_KEY } from "../personal/chatSyncTimes";
import {
  CACHE_DIRECTORY as THREAD_CACHE_DIRECTORY,
  wipeThreadCache,
} from "../personal/nativeCache";
import { wipeVoiceCalls } from "../voice/voiceWipe";
import { decryptFile, deleteCacheKey, encryptFile, purgeLegacyPlaintext } from "./secureStorage";
import {
  discardOutbox,
  OUTBOX_REMOVED_STORAGE_KEY,
  OUTBOX_STORAGE_KEY,
} from "@hbots/personal-client/composer/outbox";
import type { BlobStore } from "@hbots/personal-client/ports/blobStore";
import type { Clock } from "@hbots/personal-client/ports/clock";
import type { Confirm, ConfirmRequest } from "@hbots/personal-client/ports/confirm";
import type { Ids } from "@hbots/personal-client/ports/ids";
import type { KeyValueStore } from "@hbots/personal-client/ports/keyValueStore";
import type { Lifecycle, LifecycleState } from "@hbots/personal-client/ports/lifecycle";
import type { PersonalPorts } from "@hbots/personal-client/ports/personalPorts";

/**
 * Expo SecureStore only accepts `[A-Za-z0-9._-]` in a key, while the package
 * uses readable keys such as `t3code:chats-snapshot:v3`. Every other byte
 * becomes `_xx`, and `_` itself becomes `__`, so the mapping cannot collide.
 */
export function secureStoreKey(key: string): string {
  return `kv.${key.replace(/[^A-Za-z0-9]/g, (char) => `_${char.charCodeAt(0).toString(16).padStart(2, "0")}`).replaceAll("_", "__")}`;
}

export function createSecureKeyValueStore(): KeyValueStore {
  const cache = new Map<string, string | null>();
  const read = (key: string): string | null => {
    const encoded = secureStoreKey(key);
    if (cache.has(encoded)) {
      return cache.get(encoded) ?? null;
    }
    try {
      const value = SecureStore.getItem(encoded);
      cache.set(encoded, value);
      return value;
    } catch {
      return null;
    }
  };
  return {
    getItem: read,
    setItem: (key, value) => {
      const encoded = secureStoreKey(key);
      cache.set(encoded, value);
      try {
        SecureStore.setItem(encoded, value);
      } catch {
        // The in-memory copy still serves this run; the next launch retries.
      }
    },
    removeItem: (key) => {
      const encoded = secureStoreKey(key);
      cache.set(encoded, null);
      void SecureStore.deleteItemAsync(encoded).catch(() => undefined);
    },
    subscribe: () => () => undefined,
  };
}

export interface NativeBlob {
  readonly uri: string;
  readonly size: number;
  readonly mimeType: string;
  readonly name: string;
}

const BLOB_DIRECTORY = "hbots-blobs";
/** Plain copies made for one upload. They live in the cache folder and go as soon as the message leaves the queue. */
const OPEN_DIRECTORY = "hbots-blobs-open";
/**
 * Large attachments (videos) are kept as plain copies in the app's private
 * folder instead of sealed ones: the Keystore's AES-GCM releases plaintext only
 * after the tag check, so opening a 200 MB sealed copy holds the whole file in
 * memory. They go when the message leaves the queue, and on sign-out.
 */
const LARGE_DIRECTORY = "hbots-blobs-large";
const LARGE_BLOB_BYTES = 24 * 1024 * 1024;

/** Set by a wipe: a copy that was already running cannot recreate the folder after it. */
let blobsSealed = false;

/** The live session's store, so a wipe clears its in-memory cache as well as SecureStore. */
let activeKeyValueStore: KeyValueStore | null = null;

/** Deletes every stored attachment and the folder itself, until a new session starts. */
export function wipeBlobDirectory(): void {
  blobsSealed = true;
  for (const root of [
    new Directory(Paths.document, BLOB_DIRECTORY),
    new Directory(Paths.document, LARGE_DIRECTORY),
    new Directory(Paths.cache, OPEN_DIRECTORY),
  ]) {
    if (root.exists) root.delete();
  }
}

/**
 * Entries of the app cache folder that are not session data. The update
 * bundle is kept there; everything else is ours or a library's
 * (the HTTP cache, the image cache, share intake, upload copies).
 */
const KEPT_CACHE_ENTRIES: ReadonlySet<string> = new Set(["updates"]);

/**
 * Deletes everything in the app cache folder, not a list of names: a library
 * that starts caching tomorrow must not outlive a sign-out. Includes the share
 * intake folder, which holds the text and files someone shared into the app.
 */
export function wipeCacheRoot(): void {
  const root = new Directory(Paths.cache);
  if (!root.exists) return;
  for (const entry of root.list()) {
    if (KEPT_CACHE_ENTRIES.has(entry.name)) continue;
    try {
      entry.delete();
    } catch (cause) {
      console.warn("Could not remove a cache entry on sign-out.", cause);
    }
  }
}

/** Written once the pre-encryption files are gone, so the scan runs on the first start after the upgrade only. */
const LEGACY_PURGE_MARKER = "hbots.legacy-cache-purged.v1";

/**
 * First start after the upgrade that encrypts the cache: deletes the plaintext
 * thread cache, plaintext attachments and the old HTTP and image caches. A
 * cache is rebuilt from the server, so deleting is safer than converting. Safe
 * to call on every start; it does nothing after it has succeeded once.
 */
export function purgeLegacyCache(): void {
  try {
    if (SecureStore.getItem(LEGACY_PURGE_MARKER) === "done") return;
  } catch {
    // An unreadable marker means the purge runs again, which is harmless.
  }
  try {
    const purged = purgeLegacyPlaintext([
      new Directory(Paths.document, THREAD_CACHE_DIRECTORY).uri,
      new Directory(Paths.document, BLOB_DIRECTORY).uri,
    ]);
    if (!purged) return;
    wipeCacheRoot();
    SecureStore.setItem(LEGACY_PURGE_MARKER, "done");
  } catch (cause) {
    console.warn("Could not remove the old unencrypted cache.", cause);
  }
}

/**
 * Forgets every queued message. The in-memory queue goes first so a send that
 * is about to start finds nothing, then the stored copies are deleted and the
 * deletes are awaited: a sign-out that returns has really removed them.
 */
async function wipeOutbox(): Promise<void> {
  discardOutbox();
  await Promise.all(
    [OUTBOX_STORAGE_KEY, OUTBOX_REMOVED_STORAGE_KEY].map((key) =>
      SecureStore.deleteItemAsync(secureStoreKey(key)),
    ),
  );
}

/**
 * Forgets every saved outgoing send. The index lists the per-chat keys; their
 * attachment copies live in the blob directory, which the sign-out wipe
 * deletes as well.
 */
async function wipeOutgoing(): Promise<void> {
  const store = activeKeyValueStore;
  let indexRaw: string | null = null;
  try {
    indexRaw =
      store?.getItem(OUTGOING_INDEX_KEY) ?? SecureStore.getItem(secureStoreKey(OUTGOING_INDEX_KEY));
  } catch {
    return;
  }
  const keys = parseOutgoingIndex(indexRaw);
  await Promise.all(
    keys.map((key) =>
      store !== null
        ? Promise.resolve(store.removeItem(key))
        : SecureStore.deleteItemAsync(secureStoreKey(key)).catch(() => undefined),
    ),
  );
  if (store !== null) store.removeItem(OUTGOING_INDEX_KEY);
  else await SecureStore.deleteItemAsync(secureStoreKey(OUTGOING_INDEX_KEY)).catch(() => undefined);
}

/** Forgets when each chat last synced. */
async function wipeChatSyncTimes(): Promise<void> {
  if (activeKeyValueStore !== null) activeKeyValueStore.removeItem(CHAT_SYNC_TIMES_KEY);
  else await SecureStore.deleteItemAsync(secureStoreKey(CHAT_SYNC_TIMES_KEY));
}

/**
 * Everything this phone kept for a signed-in session: cached chats, queued
 * messages and attachments, the app cache folder (HTTP, image, share intake)
 * and the key. Resolves once the asynchronous deletes finished.
 */
export async function wipeLocalData(): Promise<void> {
  // Everything synchronous happens before the first await, so a caller that
  // does not wait still gets the folders, the key and the queue in memory gone.
  const stored = wipeOutbox().catch((cause: unknown) => {
    console.warn("Could not remove the queued messages on sign-out.", cause);
  });
  const outgoing = wipeOutgoing().catch((cause: unknown) => {
    console.warn("Could not remove the unsent messages on sign-out.", cause);
  });
  const syncTimes = wipeChatSyncTimes().catch((cause: unknown) => {
    console.warn("Could not remove the chat sync times on sign-out.", cause);
  });
  for (const wipe of [
    wipeThreadCache,
    wipeBlobDirectory,
    wipeCacheRoot,
    deleteCacheKey,
    wipeNativeNotifications,
    wipeVoiceCalls,
    wipeNativeLauncher,
  ]) {
    try {
      wipe();
    } catch (cause) {
      console.warn("Could not remove local data on sign-out.", cause);
    }
  }
  await Promise.all([stored, outgoing, syncTimes]);
}

export function createFileBlobStore(): BlobStore<NativeBlob> {
  blobsSealed = false;
  const root = new Directory(Paths.document, BLOB_DIRECTORY);
  const open = new Directory(Paths.cache, OPEN_DIRECTORY);
  const large = new Directory(Paths.document, LARGE_DIRECTORY);
  // Plain copies from a run that ended mid-upload do not outlive that run.
  if (open.exists) open.delete();
  const ensure = (directory: Directory) => {
    if (!directory.exists) {
      directory.create({ intermediates: true });
    }
    return directory;
  };
  const nameOf = (key: string) => key.replaceAll("/", "_");
  const fileFor = (key: string) => new File(ensure(root), nameOf(key));
  const removeMatching = (directory: Directory, prefix: string) => {
    if (!directory.exists) return;
    for (const entry of directory.list()) {
      if (entry instanceof File && entry.name.startsWith(prefix)) {
        entry.delete();
      }
    }
  };
  return {
    put: async (key, payload) => {
      if (blobsSealed) throw new Error("Local data was removed on sign-out.");
      const target = fileFor(key);
      if (target.exists) target.delete();
      const plain = new File(ensure(large), nameOf(key));
      if (plain.exists) plain.delete();
      if (payload.size > LARGE_BLOB_BYTES) {
        new File(payload.uri).copy(plain);
        return;
      }
      if (!(await encryptFile(payload.uri, target.uri))) {
        throw new Error("The attachment could not be stored.");
      }
    },
    get: async (key) => {
      if (blobsSealed) return null;
      const plainCopy = new File(ensure(large), nameOf(key));
      if (plainCopy.exists) {
        return {
          uri: plainCopy.uri,
          size: plainCopy.size ?? 0,
          mimeType: "application/octet-stream",
          name: nameOf(key),
        };
      }
      const stored = fileFor(key);
      if (!stored.exists) return null;
      const plain = new File(ensure(open), nameOf(key));
      if (plain.exists) plain.delete();
      if (!(await decryptFile(stored.uri, plain.uri))) return null;
      return {
        uri: plain.uri,
        size: plain.size ?? 0,
        mimeType: "application/octet-stream",
        name: nameOf(key),
      };
    },
    deletePrefix: async (prefix) => {
      if (blobsSealed) return;
      removeMatching(ensure(root), nameOf(prefix));
      removeMatching(large, nameOf(prefix));
      removeMatching(open, nameOf(prefix));
    },
    keys: async () =>
      blobsSealed
        ? []
        : [ensure(root), ensure(large)].flatMap((directory) =>
            directory
              .list()
              .filter((entry): entry is File => entry instanceof File)
              .map((file) => file.name),
          ),
    sizeOf: (payload) => payload.size,
  };
}

export function createNativeClock(): Clock {
  return {
    now: () => Date.now(),
    setTimeout: (work, delayMs) => {
      const timer = setTimeout(work, delayMs);
      return () => clearTimeout(timer);
    },
    whenIdle: (work, fallbackMs) => {
      const fallback = setTimeout(work, fallbackMs);
      let interaction: { cancel: () => void } | null = null;
      const run = () => {
        clearTimeout(fallback);
        work();
      };
      interaction = InteractionManager.runAfterInteractions(run);
      return () => {
        clearTimeout(fallback);
        interaction?.cancel();
      };
    },
    nextFrame: (work) => {
      const frame = requestAnimationFrame(work);
      return () => cancelAnimationFrame(frame);
    },
  };
}

export function createNativeLifecycle(): Lifecycle {
  const current = (): LifecycleState =>
    AppState.currentState === "active" ? "foreground" : "background";
  return {
    current,
    subscribe: (listener) => {
      const subscription = AppState.addEventListener("change", (state) => {
        listener(state === "active" ? "foreground" : "background");
      });
      return () => subscription.remove();
    },
  };
}

export function createNativeConfirm(): Confirm {
  return {
    confirm: (request: ConfirmRequest) =>
      new Promise<boolean>((resolve) => {
        Alert.alert(
          request.title,
          request.body,
          [
            { text: "Cancel", style: "cancel", onPress: () => resolve(false) },
            {
              text: request.confirmLabel ?? "OK",
              style: request.destructive ? "destructive" : "default",
              onPress: () => resolve(true),
            },
          ],
          { cancelable: true, onDismiss: () => resolve(false) },
        );
      }),
  };
}

export function createNativeIds(): Ids {
  return { randomUUID: () => Crypto.randomUUID() };
}

export function createNativePorts(): PersonalPorts<NativeBlob> {
  purgeLegacyCache();
  const kv = createSecureKeyValueStore();
  activeKeyValueStore = kv;
  return {
    kv,
    blobs: createFileBlobStore(),
    clock: createNativeClock(),
    lifecycle: createNativeLifecycle(),
    confirm: createNativeConfirm(),
    ids: createNativeIds(),
  };
}
