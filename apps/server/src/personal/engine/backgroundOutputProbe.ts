import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

/**
 * When background commands last wrote output, for the stuck check. Claude
 * Code writes each background command's output to
 * `<root>/<project>/<session>/tasks/<taskId>.output` (see
 * ClaudeTaskOutputTail.ts); a gate that is still printing keeps its file's
 * mtime moving even while no turn runs, so a long but busy gate is never
 * reported as stuck.
 *
 * Best effort and cheap: located files are remembered, a task id that could
 * not be found is searched for again at most once per {@link MISS_RETRY_MS},
 * and every error (no root, a layout change, a file removed) reads as "no
 * output seen", which only ever makes the check fall back to turn activity.
 */

/** Claude's background task ids are short, plain tokens; anything else is never a path part. */
const TASK_ID = /^[A-Za-z0-9_-]{1,80}$/;
/** How long a task id that was not found waits before the directories are read again. */
const MISS_RETRY_MS = 2 * 60_000;
/** Bound on remembered entries; a long-running server forgets the oldest. */
const MAX_REMEMBERED = 512;

export interface BackgroundOutputProbe {
  /** The newest mtime (epoch ms) among these background tasks' output files, or null. */
  readonly newestOutputMs: (taskIds: ReadonlyArray<string>) => Promise<number | null>;
}

const remember = <V>(map: Map<string, V>, key: string, value: V) => {
  map.delete(key);
  map.set(key, value);
  if (map.size > MAX_REMEMBERED) {
    const oldest = map.keys().next();
    if (oldest.done !== true) map.delete(oldest.value);
  }
};

const listDirectory = (directory: string): Promise<ReadonlyArray<string>> =>
  NodeFSP.readdir(directory).catch(() => []);

export const makeBackgroundOutputProbe = (
  root: string | undefined,
  options: { readonly now?: () => number } = {},
): BackgroundOutputProbe => {
  const now = options.now ?? Date.now;
  const located = new Map<string, string>();
  const missedAt = new Map<string, number>();

  /** One walk of `<root>/*\/*\/tasks` for every id still unknown. */
  const locate = async (wanted: ReadonlySet<string>) => {
    if (root === undefined || wanted.size === 0) return;
    const remaining = new Set(wanted);
    for (const project of await listDirectory(root)) {
      const projectPath = NodePath.join(root, project);
      for (const session of await listDirectory(projectPath)) {
        const tasksPath = NodePath.join(projectPath, session, "tasks");
        for (const name of await listDirectory(tasksPath)) {
          if (!name.endsWith(".output")) continue;
          const taskId = name.slice(0, -".output".length);
          if (!remaining.has(taskId)) continue;
          remember(located, taskId, NodePath.join(tasksPath, name));
          remaining.delete(taskId);
          if (remaining.size === 0) return;
        }
      }
    }
    const at = now();
    for (const taskId of remaining) remember(missedAt, taskId, at);
  };

  const newestOutputMs: BackgroundOutputProbe["newestOutputMs"] = async (taskIds) => {
    if (root === undefined) return null;
    const ids = [...new Set(taskIds)].filter((taskId) => TASK_ID.test(taskId));
    if (ids.length === 0) return null;
    const at = now();
    const unknown = new Set(
      ids.filter((taskId) => {
        if (located.has(taskId)) return false;
        const missed = missedAt.get(taskId);
        return missed === undefined || at - missed >= MISS_RETRY_MS;
      }),
    );
    try {
      await locate(unknown);
    } catch {
      // A walk that fails part way leaves what it found; the rest retries later.
    }
    let newest: number | null = null;
    for (const taskId of ids) {
      const path = located.get(taskId);
      if (path === undefined) continue;
      const stat = await NodeFSP.stat(path).catch(() => null);
      if (stat === null) {
        // Removed or moved: look again next time rather than trust the old path.
        located.delete(taskId);
        continue;
      }
      if (newest === null || stat.mtimeMs > newest) newest = stat.mtimeMs;
    }
    return newest;
  };

  return { newestOutputMs };
};
