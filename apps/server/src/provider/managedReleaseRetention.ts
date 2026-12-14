// hbots hold managed-provider-rollback.
// Upstream's managed installers (Antigravity, Codex) prune every inactive release when one
// activates and at startup. The fork's "Go back" (a targeted switch after an update fails its
// smoke check) needs the release the update replaced, so pruning keeps the newest inactive one.
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

/** The most recently modified of `directories`, or null when none can be read. */
export const newestDirectory = (
  fs: FileSystem.FileSystem,
  directories: ReadonlyArray<string>,
): Effect.Effect<string | null> =>
  Effect.gen(function* () {
    let newest: { readonly directory: string; readonly modifiedAt: number } | null = null;
    for (const directory of directories) {
      const info = yield* fs.stat(directory).pipe(Effect.option);
      if (Option.isNone(info)) continue;
      const modifiedAt = Option.match(info.value.mtime, {
        onNone: () => 0,
        onSome: (date) => date.getTime(),
      });
      if (newest === null || modifiedAt > newest.modifiedAt) newest = { directory, modifiedAt };
    }
    return newest?.directory ?? null;
  });
