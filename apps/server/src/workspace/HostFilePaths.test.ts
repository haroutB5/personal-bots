import { describe, expect, it } from "vite-plus/test";

import { hostPathCandidates, isProtectedHostPath, type HostPathContext } from "./HostFilePaths.ts";

const context: HostPathContext = {
  workspaceRoot: "/home/harout/.personal-bots/dev/personal-workspace",
  homeDir: "/home/harout",
  pathMap: "C:/Users/Ht=/home/harout;C:/Claude/AI=/home/harout/Claude/AI",
};

describe("hostPathCandidates", () => {
  it("tries the workspace first, then the home folder, for a relative path", () => {
    expect(hostPathCandidates(".personal-bots/qa/x/RESULT.md", context)).toEqual([
      "/home/harout/.personal-bots/dev/personal-workspace/.personal-bots/qa/x/RESULT.md",
      "/home/harout/.personal-bots/qa/x/RESULT.md",
    ]);
  });

  it("tries only the home folder when the chat has no workspace", () => {
    expect(hostPathCandidates("notes/a.md", { ...context, workspaceRoot: undefined })).toEqual([
      "/home/harout/notes/a.md",
    ]);
  });

  it("uses an absolute path as it is", () => {
    expect(hostPathCandidates("/tmp/report.pdf", context)).toEqual(["/tmp/report.pdf"]);
  });

  it("expands ~/ under the home folder", () => {
    expect(hostPathCandidates("~/Claude/AI/notes.md", context)).toEqual([
      "/home/harout/Claude/AI/notes.md",
    ]);
  });

  it("maps a Windows path through the path map, longest root first", () => {
    expect(hostPathCandidates("C:/Claude/AI/dev-team/HANDBOOK.md", context)).toEqual([
      "/home/harout/Claude/AI/dev-team/HANDBOOK.md",
    ]);
    expect(hostPathCandidates("C:\\Users\\Ht\\Desktop\\a.md", context)).toEqual([
      "/home/harout/Desktop/a.md",
    ]);
  });

  it("has no candidate for a Windows path outside the map", () => {
    expect(hostPathCandidates("D:/other/file.md", context)).toEqual([]);
    expect(hostPathCandidates("C:/Claude/AI/x.md", { ...context, pathMap: undefined })).toEqual([]);
  });

  it("keeps ../ from climbing out of the workspace or the home folder", () => {
    expect(hostPathCandidates("../../../../etc/passwd", context)).toEqual([]);
    expect(hostPathCandidates("~/../other/file.md", context)).toEqual([]);
    expect(hostPathCandidates("a/../../..//secret.md", context)).toEqual([]);
  });

  it("rejects empty paths and NUL bytes", () => {
    expect(hostPathCandidates("  ", context)).toEqual([]);
    expect(hostPathCandidates("a\0b.md", context)).toEqual([]);
  });
});

describe("isProtectedHostPath", () => {
  it.each([
    "/home/harout/.env",
    "/home/harout/app/.env.local",
    "/home/harout/.personal-bots/dev/userdata/state.sqlite",
    "/home/harout/.personal-bots/dev/userdata/state.sqlite-wal",
    "/home/harout/.personal-bots/dev/userdata/secrets/key",
    "/home/harout/.personal-bots/dev/userdata/settings.json",
    "/home/harout/.personal-bots/dev/userdata/providers/antigravity/ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32/antigravity-acp/antigravity-oauth-token",
    "/home/harout/.personal-bots/dev/userdata/providers/antigravity/ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32/antigravity-acp/acp_token.json",
    "/home/harout/.personal-bots/dev/userdata/providers/antigravity/ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32/antigravity-acp/settings.json",
    "/home/harout/.personal-bots/dev/userdata/providers/antigravity/ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32/antigravity-acp/conversations/abc.db",
    "/home/harout/.personal-bots/dev/userdata/providers/antigravity/ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32/usage-home/.gemini/antigravity-cli/antigravity-oauth-token",
    "/home/harout/.personal-bots/dev/userdata/providers/antigravity/ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32/antigravity-acp/brain/top-level.png",
    "/home/harout/.personal-bots/dev/userdata/providers/antigravity/ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32/antigravity-acp/brain/156330c8-7692-4d44-91e9-812f7e5ba0e1/.system_generated/logs/transcript.jsonl",
    "/home/harout/.personal-bots/dev/userdata/providers/antigravity/ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32/antigravity-acp/brain/156330c8-7692-4d44-91e9-812f7e5ba0e1/.env",
    "/home/harout/.personal-bots/dev/userdata/providers/antigravity/ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32/antigravity-acp/brain/156330c8-7692-4d44-91e9-812f7e5ba0e1/../../antigravity-oauth-token",
    "/home/harout/.personal-bots/dev/userdata/providers/antigravity/not-a-hash/antigravity-acp/brain/156330c8-7692-4d44-91e9-812f7e5ba0e1/shot.png",
    "/home/harout/.personal-bots/dev/personal/browser-profiles/default/Default/Cookies",
    "/home/harout/.personal-bots/dev/personal/browser-profiles/default/Default/Login Data",
    "/home/harout/.personal-bots/dev/personal/browser-profiles/default/Local State",
    "/home/harout/.personal-bots/dev/personal/browser-profiles/default/Default/Web Data",
    "/home/harout/.config/BraveSoftware/Brave-Browser/Default/Cookies",
    "/home/harout/.config/google-chrome/Default/Login Data",
    "/home/harout/.config/chromium/Default/Local State",
    "/home/harout/.config/mozilla/firefox/x/logins.json",
    "/home/harout/.pgpass",
    "/home/harout/.my.cnf",
    "/etc/sudoers.d/90-cloud-init-users",
    "/home/harout/.ssh/id_ed25519",
    "/home/harout/.ssh/config",
    "/home/harout/.ssh2/id",
    "/home/harout/.aws/credentials",
    "/home/harout/.config/gh/hosts.yml",
    "/home/harout/.docker/config.json",
    "/home/harout/.local/share/keyrings/login.keyring",
    "/home/harout/.bash_history",
    "/home/harout/.zsh_history",
    "/home/harout/.mysql_history",
    "/home/harout/.psql_history",
    "/home/harout/.python_history",
    "/home/harout/.node_repl_history",
    "/home/harout/.irb_history",
    "/home/harout/.sqlite_history",
    "/home/harout/.lesshst",
    "/home/harout/.viminfo",
    "/home/harout/.local/share/fish/fish_history",
    "/home/harout/.claude.json",
    "/home/harout/.claude.json.backup",
    "/home/harout/.claude/projects/x/y.jsonl",
    "/home/harout/.claude/.credentials.json",
    "/home/harout/.codex/config.toml",
    "/home/harout/.gemini/oauth_creds.json",
    "/home/harout/.config/Bitwarden/data.json",
    "/home/harout/.config/1Password/op-account.json",
    "/home/harout/.config/Bitwarden CLI/data.json",
    "/home/harout/.var/app/com.bitwarden.desktop/config/Bitwarden/data.json",
    "/home/harout/.var/app/com.1password.1Password/config/1Password/x",
    "/home/harout/.local/share/kwalletd/kdewallet.kwl",
    "/home/harout/.local/share/keyrings/login.keyring.bak",
    "/home/harout/.cache/claude/x",
    "/home/harout/.local/state/claude/x",
    "/home/harout/.config/claude/x",
    "/home/harout/.config/codex/x",
    "/home/harout/.node_repl_history.bak",
    "/home/harout/.history",
    "/home/harout/.sh_history",
    "/home/harout/.bash_history.old",
    "/home/harout/.claude.json.bak",
    "/home/harout/.zhistory",
    "/home/harout/.local/share/zsh/history",
    "/home/harout/.local/share/recently-used.xbel",
    "/home/harout/work/auth.json",
    "/home/harout/work/server.pem",
    "/home/harout/work/private.key",
    "/home/harout/work/github-token.txt",
    "/home/harout/.npmrc",
    "/home/harout/.git-credentials",
    "/etc/shadow",
    "/proc/self/environ",
    "/run/secrets/db",
    "/home/harout/x/y/.env",
  ])("refuses %s", (target) => {
    expect(isProtectedHostPath(target)).toBe(true);
  });

  it.each([
    "/home/harout/.personal-bots/qa/backend-16697-lock/RESULT.md",
    "/home/harout/.personal-bots/dev/userdata/attachments/a-b.png",
    "/home/harout/.personal-bots/dev/userdata/browser-artifacts/a-b.png",
    "/home/harout/.personal-bots/dev/userdata/providers/antigravity/ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32/antigravity-acp/brain/156330c8-7692-4d44-91e9-812f7e5ba0e1/v08-drawer.png",
    "/home/harout/.personal-bots/dev/userdata/providers/antigravity/ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32/antigravity-acp/brain/156330c8-7692-4d44-91e9-812f7e5ba0e1/scratch/verify-shots/v08-drawer.png",
    "/home/harout/.personal-bots/dev/userdata/providers/antigravity/ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32/antigravity-acp/brain/156330c8-7692-4d44-91e9-812f7e5ba0e1/scratch/demo.mp4",
    "/home/harout/work/.env.example",
    "/home/harout/work/.env.template",
    "/home/harout/Claude/AI/dev-team/HANDBOOK.md",
    "/home/harout/.gitconfig",
    "/home/harout/.git/config",
    "/home/harout/Documents/passwords.txt",
    "/home/harout/Documents/claude/notes.md",
    "/home/harout/work/docs/history.md",
    "/home/harout/work/src/history/index.ts",
    "/home/harout/work/data/keyrings/list.json",
    "/home/harout/work/docs/bitwarden-setup.md",
    "/home/harout/work/docs/1password.md",
    "/home/harout/.config/Code/User/settings.json",
    "/home/harout/.config/fish/fish_variables",
    "/home/harout/.config/systemd/user/x.service",
    "/home/harout/work/src/config.ts",
    "/tmp/report.pdf",
    "/home/harout/work/package.json",
    "/home/harout/work/keyboard.md",
  ])("allows %s", (target) => {
    expect(isProtectedHostPath(target)).toBe(false);
  });

  it("looks through ../ and backslashes", () => {
    expect(isProtectedHostPath("/home/harout/work/../.ssh/id_rsa")).toBe(true);
    expect(isProtectedHostPath("C:\\Users\\Ht\\.ssh\\id_rsa")).toBe(true);
  });

  it("lets a denied folder win over the .env.example template exemption", () => {
    expect(isProtectedHostPath("/home/harout/.ssh/.env.example")).toBe(true);
    expect(
      isProtectedHostPath("/home/harout/.config/BraveSoftware/Brave-Browser/.env.example"),
    ).toBe(true);
    expect(isProtectedHostPath("/home/harout/.personal-bots/dev/userdata/.env.example")).toBe(true);
  });
});
