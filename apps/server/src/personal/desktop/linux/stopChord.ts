/**
 * The desktop stop chord is one global Hyprland bind: any server that arms it
 * replaces nobody else's, but removing it removes it for everyone. So only the
 * live server arms it, and each armed server records that it holds the bind so
 * that the last one to leave is the only one that removes it.
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { readProcessStartTime } from "./browserWindows.ts";

/**
 * Only the live data root may add or remove the key, so no spawner of a test or
 * throwaway server has to remember anything. `PB_DESKTOP_LINUX_STOP_CHORD=off`
 * turns it off there too; nothing turns it on elsewhere. The home comes from
 * the account, not `HOME`, which throwaway servers point at their own root.
 */
export function stopChordEnabled(
  baseDir: string,
  environment: NodeJS.ProcessEnv,
  home: string = NodeOS.userInfo().homedir,
): boolean {
  if (environment.PB_DESKTOP_LINUX_STOP_CHORD?.trim() === "off") return false;
  if (environment.VITEST || environment.NODE_ENV === "test") return false;
  return NodePath.resolve(baseDir) === NodePath.resolve(home, ".personal-bots", "dev");
}

let holds = 0;

/** This driver's record that it uses the bind, under `dir/stop.holders`. */
export function createStopChordHold(dir: string): {
  take: () => void;
  release: () => boolean;
} {
  const holders = NodePath.join(dir, "stop.holders");
  holds += 1;
  const own = NodePath.join(holders, `${process.pid}-${holds}`);
  return {
    /** Safe to repeat. */
    take: () => {
      NodeFS.mkdirSync(holders, { recursive: true });
      NodeFS.writeFileSync(own, readProcessStartTime(process.pid) ?? "");
    },
    /**
     * Drops the record. True when no running process still holds the bind;
     * records left by dead processes are cleared on the way.
     */
    release: () => {
      try {
        NodeFS.rmSync(own, { force: true });
        let others = false;
        for (const name of NodeFS.readdirSync(holders)) {
          const file = NodePath.join(holders, name);
          const started = readProcessStartTime(Number.parseInt(name, 10));
          if (started !== null && NodeFS.readFileSync(file, "utf8") === started) others = true;
          else NodeFS.rmSync(file, { force: true });
        }
        return !others;
      } catch {
        // No record can be read: leave the key rather than take someone else's.
        return false;
      }
    },
  };
}
