import { describe, expect, it } from "vite-plus/test";

import { releaseWaitKind } from "./releaseWaitCommand.ts";

/** The command that held 1.68.24 up for an hour, word for word. */
const THE_1_68_24_WAIT =
  "until [ -z \"$(systemctl --user list-units --state=active --plain --no-legend 'hbots-release-run-*.service')\" ]; do sleep 20; done";

const RESULT = "/home/harout/.personal-bots/run/restart-1.68.25-result.json";
const LOG = "/home/harout/.personal-bots/run/restart-1.68.25.log";

describe("releaseWaitKind", () => {
  it.each([
    THE_1_68_24_WAIT,
    `${THE_1_68_24_WAIT}; echo free`,
    "while systemctl --user is-active --quiet hbots-release-run-1.68.25.service; do sleep 5; done",
    "while systemctl --user list-units 'hbots-release*' | grep -q running\ndo\n  sleep 30\ndone",
    'while true; do s=$(systemctl --user is-active hbots-release-run-1.68.25); [ "$s" = active ] || break; sleep 30; done',
    "for i in $(seq 60); do systemctl --user is-active hbots-release-run-1.68.25 || break; sleep 10; done",
    `until grep -q live_verified ${RESULT}; do sleep 15; done; cat ${RESULT}`,
    "until grep -qE 'live|rolled' ~/.personal-bots/run/restart-*-result.json; do sleep 15; done",
    'v=1.68.25; until grep -q live "$HOME/.personal-bots/run/restart-$v-result.json"; do sleep 15; done',
    "u='hbots-release-run-*.service'; until [ -z \"$(systemctl --user list-units --plain --no-legend $u)\" ]; do sleep 20; done",
    "armed() { systemctl --user is-active -q 'hbots-release-run-*'; }; while armed; do sleep 20; done",
    `tail -f ${LOG}`,
    `tail -n 5 -F ${LOG} | grep --line-buffered -E 'live|rolled'`,
    `LOG=${LOG}\ntimeout 600 tail -f "\${LOG}"`,
    "journalctl --user -u hbots-release-run-1.68.25 -f",
    "journalctl --user -fu hbots-release-run-1.68.25",
    "watch -n 10 systemctl --user status hbots-release-run-1.68.25",
    `inotifywait -e modify ${RESULT}`,
    "sleep 300; systemctl --user list-units 'hbots-release-run-*'",
    `sleep 5m && cat ${RESULT}`,
    `sleep $WAIT; cat ${RESULT}`,
    `nohup bash -c "until grep -q live ${RESULT}; do sleep 20; done" > /tmp/w.log 2>&1 &`,
    `bash -lc 'tail -f ${LOG}'`,
    `bash <<'EOF'\nuntil grep -q live ${RESULT}; do sleep 9; done\nEOF`,
    `git status\n# wait for it\n${THE_1_68_24_WAIT}`,
  ])("a wait on the release: %s", (command) => {
    expect(releaseWaitKind(command)).toBe("release");
  });

  it.each([
    "until /home/harout/Claude/AI/dev-team/tools/heavy-job.sh --label t -- pnpm test; do sleep 60; done",
    "while ! heavy-job.sh --label t -- pnpm test; do sleep 60; done",
    "for i in 1 2 3 4 5; do heavy-job.sh --label t -- pnpm test && break; sleep 120; done",
  ])("a loop that asks heavy-job.sh again and again: %s", (command) => {
    expect(releaseWaitKind(command)).toBe("retry-loop");
  });

  it.each([
    // One look at the unit, the result or the log.
    "systemctl --user list-units --state=active --plain --no-legend 'hbots-release-run-*.service'",
    "systemctl --user status hbots-release-run-1.68.25 --no-pager",
    `cat ${RESULT}`,
    `jq -r .status ${RESULT}`,
    `tail -n 40 ${LOG}`,
    `tail -40 ${LOG} | cut -c1-200`,
    `grep -c busy ${LOG}; date`,
    "journalctl --user -u hbots-release-run-1.68.25 -n 50 --no-pager",
    `sleep 5; tail -n 3 ${LOG}`,
    `while read -r line; do echo "$line"; done < ${LOG}`,
    `for f in ~/.personal-bots/run/restart-*-result.json; do jq -r .status "$f"; done`,
    // The release tool and its finisher.
    "node /home/harout/.personal-bots/run/hbots-release-launch.mjs --version 1.68.25 --release abc123def456 --notify-thread t",
    "/home/harout/Claude/AI/dev-team/tools/hbots-release-finish.sh --launch --version 1.68.25 --release abc123def456",
    "systemd-run --user --unit=hbots-release-run-1.68.25 --collect node hbots-release.mjs --version 1.68.25",
    "systemctl --user stop hbots-release-run-1.68.25.service",
    // A wait on something else next to a look at the release.
    "until curl -sf http://127.0.0.1:9000/ready; do sleep 2; done; systemctl --user list-units 'hbots-release-run-*'",
    "until [ -f /tmp/build.done ]; do sleep 20; done; systemctl --user list-units 'hbots-release-run-*'",
    "until [ -f /tmp/build.done ]; do sleep 20; done",
    "tail -f /tmp/build.log",
    "sleep 600",
    // One heavy job, several in a row, or a wait for one that runs.
    "heavy-job.sh --label t -- pnpm test",
    "for p in web server; do heavy-job.sh --label $p -- pnpm --filter $p test; done",
    "while pgrep -f heavy-job.sh; do sleep 5; done",
    // Text about it.
    `git commit -m "stop bots that wait; until [ hbots-release-run ]; do sleep 20; done"`,
    `grep -rn "hbots-release-run" scripts | head`,
    `cat > notes.md <<'EOF'\nuntil [ -z hbots-release-run ]; do sleep 20; done\nEOF`,
    "ls # until hbots-release-run ends; do sleep 60; done",
    "",
  ])("not a wait on the release: %s", (command) => {
    expect(releaseWaitKind(command)).toBeNull();
  });

  it("gives up on generated text and never throws on broken shell", () => {
    expect(releaseWaitKind(`${THE_1_68_24_WAIT} ${"x".repeat(20_000)}`)).toBeNull();
    for (let end = 1; end < THE_1_68_24_WAIT.length; end += 1) {
      expect(() => releaseWaitKind(THE_1_68_24_WAIT.slice(0, end))).not.toThrow();
    }
  });
});
