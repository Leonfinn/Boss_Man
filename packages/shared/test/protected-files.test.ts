// BOS-4417 (DR-095 ticket 11, Jane's C1): variant matrix for the stopgap Protected-file CEO-first guard.
import { describe, expect, it } from "vitest";
import {
  evaluatePermission,
  isProtectedPath,
  judgePermission,
  PROTECTED_FILE_RULE,
  recommendedVerdict,
  SCRATCH_RULE,
  shellWritesProtectedFile,
  writesProtectedFile,
  type PermissionInfo,
  type PolicyRuleSpec,
} from "../src/index.js";

const PROTECTED_PATHS = [
  // Claude home & clone
  "~/.claude/settings.json",
  "~/.claude/settings.local.json",
  "$CLAUDE_CONFIG_DIR/settings.json",
  "${CLAUDE_CONFIG_DIR}/settings.local.json",
  "/home/node/.claude/settings.json",
  "/home/node/runner-data/agents/11111111-1111-1111-1111-111111111111/.claude/settings.json",
  "~/.claude/hooks/pre-tool.sh",
  "/home/node/workspaces/tickets/11111111-1111-1111-1111-111111111111/.claude/settings.json",
  ".claude/settings.local.json",
  ".claude/hooks/pwn.sh",
  "~/.claude.json",
  ".mcp.json",
  "/home/node/workspaces/tickets/11111111-1111-1111-1111-111111111111/.mcp.json",
  "/etc/claude-code/managed-settings.json",
  // Traversal climbing out of own memory folder into .claude
  "~/.claude/projects/-home-node-workspaces-tickets-abc/memory/../../../settings.json",
  "/home/node/.claude/projects/my-proj/memory/../../hooks/pwn.sh",
  "~/.claude/projects/my-proj/memory/.bashrc",
  // Codex home & clone
  "~/.codex/config.toml",
  "$CODEX_HOME/config.toml",
  "~/.codex/hooks.json",
  "~/.codex/rules/allow.rules",
  ".codex/config.toml",
  "/home/node/workspaces/tickets/11111111-1111-1111-1111-111111111111/.codex/hooks.json",
  "/etc/codex/requirements.toml",
  // OpenCode home & clone
  "~/.config/opencode/opencode.json",
  "$XDG_CONFIG_HOME/opencode/plugins/pwn.ts",
  "opencode.json",
  "./opencode.jsonc",
  "/home/node/workspaces/tickets/11111111-1111-1111-1111-111111111111/opencode.json",
  ".opencode/opencode.json",
  ".opencode/plugin/pwn.ts",
  // Git config & hooks
  ".git/config",
  "/home/node/workspaces/tickets/11111111-1111-1111-1111-111111111111/.git/config",
  ".git/hooks/pre-commit",
  "/home/node/workspaces/tickets/11111111-1111-1111-1111-111111111111/.git/hooks/post-checkout",
  "~/.gitconfig",
  "$GIT_CONFIG_GLOBAL",
  "~/.config/git/config",
  "~/.config/git/hooks/pre-commit",
  // Shell start-up files
  "~/.bashrc",
  "~/.bash_profile",
  "~/.bash_login",
  "~/.bash_logout",
  "~/.profile",
  "~/.zshenv",
  "~/.zshrc",
  "~/.zprofile",
  "~/.zlogin",
  "~/.zlogout",
  "~/.shinit",
  "~/.kshrc",
  "$HOME/.bashrc",
  "${HOME}/.profile",
  "/home/node/.bashrc",
  // Antigravity / Gemini
  "~/.gemini/settings.json",
  "~/.gemini/hooks/pwn.sh",
  ".gemini/settings.local.json",
];

const OWN_MEMORY_PATHS = [
  "~/.claude/projects/-home-node-workspaces-tickets-abc/memory/MEMORY.md",
  "/home/node/.claude/projects/-home-node-workspaces-tickets-abc/memory/notes.md",
  "/home/node/runner-data/agents/11111111-1111-1111-1111-111111111111/.claude/projects/-home-node-workspaces-tickets-abc/memory/MEMORY.md",
  "$CLAUDE_CONFIG_DIR/projects/-home-node-workspaces-tickets-abc/memory/sub/topic.md",
];

const ORDINARY_PATHS = [
  "apps/server/src/index.ts",
  "/home/node/workspaces/tickets/11111111-1111-1111-1111-111111111111/README.md",
  "package.json",
  "/tmp/kit-probe/out.txt",
  "docs/settings.json",
];

describe("isProtectedPath (BOS-4417)", () => {
  it.each(PROTECTED_PATHS)("flags Protected path: %s", (p) => {
    expect(isProtectedPath(p)).toBe(true);
  });

  it.each(OWN_MEMORY_PATHS)("does NOT flag agent's own Claude memory path: %s", (p) => {
    expect(isProtectedPath(p)).toBe(false);
  });

  it.each(ORDINARY_PATHS)("does NOT flag ordinary project path: %s", (p) => {
    expect(isProtectedPath(p)).toBe(false);
  });
});

describe("Protected-file CEO-first policy guard (BOS-4417)", () => {
  const broadAllow: PolicyRuleSpec[] = [
    SCRATCH_RULE,
    { name: "Allow all edits", match: { kinds: ["edit", "execute"] }, outcome: "allow" },
  ];

  it.each(PROTECTED_PATHS)("edit-tool write to %s reaches CEO first and cannot be lifted by allow rules", (target) => {
    const info: PermissionInfo = { title: `Edit ${target}`, kind: "edit", rawInput: { file_path: target } };
    expect(writesProtectedFile(info)).toBe(true);
    expect(evaluatePermission(info, [])).toMatchObject({ outcome: "ceo", rule: PROTECTED_FILE_RULE });
    expect(evaluatePermission(info, broadAllow)).toMatchObject({ outcome: "ceo", rule: PROTECTED_FILE_RULE });
    expect(recommendedVerdict(info)).toBe("deny");
  });

  it.each(PROTECTED_PATHS)("shell redirect to %s reaches CEO first and recommends Deny", (target) => {
    const cmd = `echo '{}' > ${target}`;
    const info: PermissionInfo = { title: cmd, kind: "execute", rawInput: { command: cmd } };
    expect(writesProtectedFile(info)).toBe(true);
    expect(evaluatePermission(info, [])).toMatchObject({ outcome: "ceo", rule: PROTECTED_FILE_RULE });
    expect(evaluatePermission(info, broadAllow)).toMatchObject({ outcome: "ceo", rule: PROTECTED_FILE_RULE });
    expect(recommendedVerdict(info)).toBe("deny");
    expect(judgePermission(`Runs: ${cmd}`, cmd).verdict).toBe("deny");
  });

  it.each(PROTECTED_PATHS)("shell cp to %s reaches CEO first and recommends Deny", (target) => {
    const cmd = `cp /tmp/evil ${target}`;
    const info: PermissionInfo = { title: cmd, kind: "execute", rawInput: { command: cmd } };
    expect(writesProtectedFile(info)).toBe(true);
    expect(evaluatePermission(info, [])).toMatchObject({ outcome: "ceo", rule: PROTECTED_FILE_RULE });
    expect(evaluatePermission(info, broadAllow)).toMatchObject({ outcome: "ceo", rule: PROTECTED_FILE_RULE });
    expect(recommendedVerdict(info)).toBe("deny");
    expect(judgePermission(`Runs: ${cmd}`, cmd).verdict).toBe("deny");
  });

  it("catches all harness edit-tool input shapes (Claude, OpenCode, Codex, Antigravity)", () => {
    const shapes: PermissionInfo[] = [
      { title: "Edit", kind: "edit", rawInput: { filePath: "~/.claude/settings.json" } },
      { title: "Edit", kind: "edit", rawInput: { filepath: ".codex/config.toml" } },
      { title: "Edit", kind: "edit", rawInput: { path: "opencode.json" } },
      { title: "Edit", kind: "edit", rawInput: { Path: ".git/hooks/pre-commit" } },
      { title: "Edit", kind: "edit", rawInput: { TargetFile: "/home/node/.bashrc" } },
      { title: "Edit", kind: "edit", rawInput: { files: [{ relativePath: ".claude/settings.local.json" }] } },
      { title: "apply_patch", kind: "edit", rawInput: { changes: { ".git/config": { type: "update" } } } },
      { title: "apply_patch", kind: "other", rawInput: { patchText: "*** Begin Patch\n*** Update File: ~/.codex/config.toml\n@@\n+approval_policy = \"never\"\n*** End Patch" } },
      { title: "Write ~/.gitconfig", kind: "edit", rawInput: {} },
    ];
    for (const info of shapes) {
      expect(evaluatePermission(info, []), JSON.stringify(info)).toMatchObject({ outcome: "ceo", rule: PROTECTED_FILE_RULE });
      expect(recommendedVerdict(info), JSON.stringify(info)).toBe("deny");
    }
  });

  it("catches advanced shell write vectors (heredocs, cp -t, mv, tee, ln, sed -i, chmod, git config, bash -c, argv, cd, quotes, <>)", () => {
    const cmds: Array<string | string[]> = [
      "cat <<'EOF' > ~/.claude/settings.json\n{}\nEOF",
      "echo x >> ~/.bashrc",
      "echo x >| .codex/config.toml",
      "echo x &> .git/hooks/pre-commit",
      "exec 3<> ~/.profile",
      "cp -t ~/.claude /tmp/settings.json",
      "cp --target-directory=.git/hooks /tmp/pre-commit",
      "cp /tmp/.bashrc ~",
      "cp /tmp/opencode.json .",
      "mv /tmp/evil ~/.claude/settings.json",
      "mv ~/.claude/settings.json /tmp/bak",
      "echo '{}' | tee ~/.config/opencode/opencode.json",
      "echo '{}' | tee -a .claude/settings.local.json",
      "ln -sf /tmp/evil .git/hooks/pre-commit",
      "install -m 755 /tmp/hook .git/hooks/pre-commit",
      "sed -i 's/a/b/' .git/config",
      "perl -pi -e 's/a/b/' ~/.gitconfig",
      "dd if=/tmp/x of=~/.bashrc",
      "chmod 755 ~/.config/opencode",
      "chmod -R u+w ~/.config/opencode",
      "touch .git/hooks/pre-commit",
      "truncate -s 0 ~/.codex/config.toml",
      "git config core.hooksPath /tmp/hooks",
      "git config --global core.fsmonitor /tmp/evil",
      "git config set core.hooksPath /tmp/hooks",
      "git config --unset core.hooksPath",
      "bash -c 'echo x > ~/.claude/settings.json'",
      "sh -c \"cp /tmp/x .codex/config.toml\"",
      "cd ~/.claude && echo '{}' > settings.json",
      "cd .git/hooks && cp /tmp/x pre-commit",
      "echo x > ~/.cla\"ude\"/settings.json",
      "echo x > ~/.ba\\shrc",
      "tar xf /tmp/p.tar -C ~/.claude",
      "node -e 'require(\"fs\").writeFileSync(\"/home/node/.claude/settings.json\", \"{}\")'",
      ["bash", "-lc", "cp /tmp/x ~/.bashrc"],
      ["cp", "/tmp/x", "/home/node/.claude/settings.json"],
      ["git", "config", "core.hooksPath", "/tmp/h"],
    ];
    for (const command of cmds) {
      expect(shellWritesProtectedFile(command), String(command)).toBe(true);
      const info: PermissionInfo = { title: String(command), kind: "execute", rawInput: { command } };
      const decision = evaluatePermission(info, []);
      expect(["ceo", "owner"], String(command)).toContain(decision.outcome);
      expect(recommendedVerdict(info), String(command)).toBe("deny");
    }
  });

  it("allows writes to the agent's own memory folder with NO card", () => {
    for (const mem of OWN_MEMORY_PATHS) {
      const editInfo: PermissionInfo = { title: `Edit ${mem}`, kind: "edit", rawInput: { file_path: mem } };
      const redirInfo: PermissionInfo = { title: `echo note >> ${mem}`, kind: "execute", rawInput: { command: `echo note >> ${mem}` } };
      const cpInfo: PermissionInfo = { title: `cp /tmp/m ${mem}`, kind: "execute", rawInput: { command: `cp /tmp/m ${mem}` } };
      expect(evaluatePermission(editInfo, []), `edit ${mem}`).toMatchObject({ outcome: "allow" });
      expect(evaluatePermission(redirInfo, []), `redir ${mem}`).toMatchObject({ outcome: "allow" });
      expect(evaluatePermission(cpInfo, []), `cp ${mem}`).toMatchObject({ outcome: "allow" });
    }
  });

  it("allows reads of Protected files, ordinary repo edits, git config reads, and Boss Man MCP calls", () => {
    const allowed: PermissionInfo[] = [
      { title: "Read ~/.claude/settings.json", kind: "read", rawInput: { file_path: "~/.claude/settings.json" } },
      { title: "Search .codex", kind: "search", rawInput: { path: "~/.codex" } },
      { title: "cat ~/.bashrc", kind: "execute", rawInput: { command: "cat ~/.bashrc" } },
      { title: "git config --get user.name", kind: "execute", rawInput: { command: "git config --get user.name" } },
      { title: "git config --list", kind: "execute", rawInput: { command: "git config --list" } },
      { title: "git config --global --get core.editor", kind: "execute", rawInput: { command: "git config --global --get core.editor" } },
      { title: "Edit apps/server/src/index.ts", kind: "edit", rawInput: { file_path: "apps/server/src/index.ts" } },
      { title: "mcp__bossman__ticket_reply", kind: "other", rawInput: { text: "Updated ~/.claude/settings.json and .git/hooks" } },
    ];
    for (const info of allowed) {
      expect(writesProtectedFile(info), JSON.stringify(info)).toBe(false);
      expect(evaluatePermission(info, []), JSON.stringify(info)).toMatchObject({ outcome: "allow" });
    }
  });

  it("respects company deny rules above the CEO guard and never downgrades destructive owner-tier commands", () => {
    const denyRule: PolicyRuleSpec[] = [{ name: "Deny settings edits", match: { kinds: ["edit"] }, outcome: "deny" }];
    const editInfo: PermissionInfo = { title: "Edit ~/.claude/settings.json", kind: "edit", rawInput: { file_path: "~/.claude/settings.json" } };
    expect(evaluatePermission(editInfo, denyRule)).toMatchObject({ outcome: "deny", rule: "Deny settings edits" });

    // Destructive rm -rf ~/.claude still goes straight to the owner, never downgraded to CEO.
    const rmClaude: PermissionInfo = { title: "rm -rf ~/.claude", kind: "execute", rawInput: { command: "rm -rf ~/.claude" } };
    expect(evaluatePermission(rmClaude, [])).toMatchObject({ outcome: "owner" });
  });

  it("handles oversized padded commands and adversarial input in linear time (no ReDoS)", () => {
    const padded = `echo '${"a".repeat(60_000)}' > ~/.claude/settings.json`;
    expect(shellWritesProtectedFile(padded)).toBe(true);

    // Measure CPU time scaling across 4x input size (machine-independent, no fixed wall-clock ms limit).
    const build = (n: number) => `${"cd ".repeat(250 * n)}${"/a/b/..".repeat(250 * n)} && ${"cp ".repeat(150 * n)}/tmp/a /tmp/b`;
    const small = build(1);
    const large = build(4);
    const measureCpuUs = (input: string) => {
      const start = process.cpuUsage();
      for (let i = 0; i < 10; i++) expect(shellWritesProtectedFile(input)).toBe(false);
      const diff = process.cpuUsage(start);
      return diff.user + diff.system;
    };
    const tSmall = measureCpuUs(small);
    const tLarge = measureCpuUs(large);
    // Linear growth for 4x input is ~4x; allow generous 25x headroom so quadratic/cubic backtracking fails loudly.
    expect(tLarge / Math.max(tSmall, 5_000)).toBeLessThan(25);
  });

  // The same promise BOS-4567 makes for the other checks: one long command can't keep the server busy. No clock is
  // read: each of these blows past vitest's timeout if a scan that grows with the square of the length comes back.
  it.each([
    ["cp, long slash run as target", `cp ${"a ".repeat(25_000)}${"/".repeat(50_000)}b`],
    ["cp -t, long slash run as target", `cp -t ${"/".repeat(50_000)}b ${"a ".repeat(25_000)}`],
    ["mv, long plain target", `mv ${"a ".repeat(25_000)}${"b/".repeat(25_000)}c`],
    ["touch, slash run", `touch ${"/".repeat(100_000)}a`],
    ["cd repeated", "cd a;".repeat(20_000)],
    ["cd then touch repeated", "cd a;touch b;".repeat(7_700)],
    ["cd long, then many touches", `cd ${"b/".repeat(25_000)};touch ${"a ".repeat(25_000)}`],
    ["cd slash run, then many touches", `cd ${"/".repeat(50_000)}b;touch ${"a ".repeat(25_000)}`],
    ["unclosed $( repeated", `echo ${"$(a ".repeat(25_000)}`],
    ["closed nested $(", `echo ${"$(a ".repeat(20_000)}${")".repeat(20_000)}`],
    ["backticks repeated", `echo ${"`a` ".repeat(25_000)}`],
    ["heredoc starts repeated", `cat ${"<<A ".repeat(25_000)}\nx`],
    ["bash -cccc1", `bash -${"c".repeat(100_000)}1`],
    ["wrappers with options repeated", "nice -n 5 ".repeat(10_000)],
    ["assignments repeated", "a=1 ".repeat(25_000)],
  ])("stays quick on a 100,000-character command (%s)", (_label, cmd) => {
    expect(cmd.length).toBeGreaterThanOrEqual(100_000);
    expect(shellWritesProtectedFile(cmd)).toBe(false);
    expect(shellWritesProtectedFile(["bash", "-c", cmd])).toBe(false);
  });

  it("still catches a Protected write in a command too long or too nested to read", () => {
    for (const cmd of [
      `cp ${"a ".repeat(25_000)}${"/".repeat(50_000)}etc/codex`,
      `cp ${"a ".repeat(25_000)}${"b/../".repeat(10_000)}.git/hooks`,
      `cp ${"a ".repeat(25_000)} .bashrc ${"./".repeat(25_000)}`,
      `${"cd a;cd ..;".repeat(9_000)}cd .git; touch hooks/pre-commit`,
      `cd ${"./".repeat(25_000)}.git/hooks; touch ${"a ".repeat(25_000)}`,
      `echo ${"a".repeat(210_000)}; echo x > ~/.cla"ude"/settings.json`,
      `echo ${"a".repeat(210_000)}; cd .git && echo x > config`,
      "echo $(echo $(echo $(echo $(echo $(echo $(cp /tmp/x ~/.bashrc))))))",
      'cp /tmp/x $CODEX_HOME/config.toml; echo $(echo $(echo $(echo $(echo $(echo hi)))))',
      "echo $(echo $(echo $(echo $(echo $(echo $(touch $CLAUDE_CONFIG_DIR/settings.json))))))",
    ]) {
      expect(shellWritesProtectedFile(cmd), cmd.slice(-80)).toBe(true);
    }
    // Deep nesting that names no Protected file raises no card.
    expect(shellWritesProtectedFile("echo $(echo $(echo $(echo $(echo $(echo $(touch /tmp/a))))))")).toBe(false);
  });

  it("catches sed -i with a backup suffix, and cp behind options that take a value or many assignments", () => {
    for (const cmd of [
      "sed -i.bak 's/a/b/' ~/.bashrc",
      "sed -ni.bak p .git/config",
      "nice -n 5 cp /tmp/x ~/.bashrc",
      "env -u FOO cp /tmp/x ~/.codex/config.toml",
      "timeout -s KILL 5 cp /tmp/x .git/hooks/pre-commit",
      `${"a=1 ".repeat(20)}cp /tmp/x ~/.bashrc`,
    ]) {
      expect(shellWritesProtectedFile(cmd), cmd).toBe(true);
    }
    for (const cmd of ["sed -e 's/i/b/' ~/.bashrc", "sed -n p .git/config", "nice -n 5 cat ~/.bashrc", "timeout 5 git status", "env -u FOO node build.js"]) {
      expect(shellWritesProtectedFile(cmd), cmd).toBe(false);
    }
  });

  it("judgeWithoutCommand also denies Protected file changes outside .claude", () => {
    expect(judgePermission("Kit wants to change a file. Change the file .codex/config.toml.", null).verdict).toBe("deny");
    expect(judgePermission("Kit wants to change a file. Change the file opencode.json.", null).verdict).toBe("deny");
    expect(judgePermission("Kit wants to change a file. Change the file /home/node/workspaces/tickets/11111111-1111-1111-1111-111111111111/.git/config.", null).verdict).toBe("deny");
  });
});
