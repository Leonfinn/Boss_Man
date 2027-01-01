// BOS-3670: how a run started with holdProjectInstructions keeps the project's own agent instruction files out, per agent
// program, while Boss Man's own skills still load. Seen with the real programs (Claude Code 2.1.316 through adapter 0.91.0,
// OpenCode 1.19.3) against a stand-in model and a repository full of planted files; look again when either is updated.
import { constants, mkdirSync, writeFileSync } from "node:fs";
import { open, readdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { instructionBundleText, isInstructionFile, type InstructionFileEntry } from "@boss-man/shared";
import path from "node:path";
import { pathToFileURL } from "node:url";

/**
 * Check the bytes on disk after the settings reset. Neither HEAD nor the index sees
 * ignored files, skip-worktree entries or the old contents of a reused ticket copy.
 * A link's git blob describes its target name, never the bytes the program reads.
 */
export async function checkoutMatches(cwd: string, expected: string | undefined): Promise<boolean> {
  if (!expected) return false;
  const files: InstructionFileEntry[] = [];
  const pending = [""];
  try {
    while (pending.length) {
      const dir = pending.pop()!;
      for (const entry of await readdir(path.join(cwd, dir), { withFileTypes: true })) {
        if (!dir && entry.name === ".git") continue;
        const name = dir ? dir + "/" + entry.name : entry.name;
        if (entry.isDirectory()) {
          pending.push(name);
          continue;
        }
        if (!isInstructionFile(name)) continue;
        if (!entry.isFile() || name.includes("\uFFFD")) return false;
        const file = await open(path.join(cwd, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const stat = await file.stat();
          if (!stat.isFile()) return false;
          const hash = createHash("sha1").update(`blob ${stat.size}\0`);
          for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk);
          files.push({ path: name, mode: stat.mode & 0o100 ? "100755" : "100644", size: stat.size, blob: hash.digest("hex") });
        } finally {
          await file.close();
        }
      }
    }
    const matches = (entries: InstructionFileEntry[]) => createHash("sha256").update(instructionBundleText(entries)).digest("hex") === expected;
    if (matches(files)) return true;
    // Packages can ship their author's local Claude settings. Those apply when
    // starting Claude in the package, never at this checkout's root. Only omit
    // ignored, untracked copies outside agent folders. Keep nested notes, rules,
    // skills and committed settings in the comparison, even in node_modules.
    const local = files.flatMap(({ path: name }) => {
      const parent = name.slice(0, -"/.claude/settings.local.json".length);
      return name.endsWith("/.claude/settings.local.json") && parent.split("/").includes("node_modules") &&
        !isInstructionFile(parent + "/file") ? [name] : [];
    });
    if (!local.length) return false;
    const { stdout } = await promisify(execFile)("git", ["--literal-pathspecs", "ls-files", "--others", "--ignored", "--exclude-standard", "-z", "--", ...local], { cwd, timeout: 5000 });
    const ignored = new Set(stdout.split("\0"));
    return matches(files.filter((file) => !ignored.has(file.path)));
  } catch {
    return false;
  }
}

/**
 * Claude Code: only the user setting source (not project or local), and a strict MCP list (the checkout's .mcp.json is not
 * read). The adapter passes both options through to Claude Code.
 */
export const HELD_PROJECT_INSTRUCTIONS_CLAUDE = { settingSources: ["user"], strictMcpConfig: true } as const;

/**
 * OpenCode: its switch for project config, and the one for skills outside its own folders (without it the checkout's
 * .agents/skills still load). Boss Man's own skills reach it through skills.paths, which neither switch touches. The first is
 * on in every run (BOS-4629), which then names the project's AGENTS.md itself (withProjectInstructions): a held run skips that.
 */
export const HELD_PROJECT_INSTRUCTIONS_OPENCODE_ENV = { OPENCODE_DISABLE_PROJECT_CONFIG: "1", OPENCODE_DISABLE_EXTERNAL_SKILLS: "1" } as const;

/**
 * The session options of a held Claude Code run. Skills in an additional directory count as project settings, so the hold
 * would switch off Boss Man's own skills too; they are handed over as a plugin of this run instead (the same files, with a
 * manifest beside them), which loads whatever the setting sources are. The agent sees them as "boss-man:<name>".
 */
export function heldClaudeOptions(skillsDir: string | null): Record<string, unknown> {
  if (!skillsDir) return { ...HELD_PROJECT_INSTRUCTIONS_CLAUDE };
  const plugin = path.join(skillsDir, ".claude");
  mkdirSync(path.join(plugin, ".claude-plugin"), { recursive: true });
  writeFileSync(path.join(plugin, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "boss-man", version: "1.0.0", description: "Skills Boss Man gives this agent" }));
  return { ...HELD_PROJECT_INSTRUCTIONS_CLAUDE, plugins: [{ type: "local", path: plugin, skipMcpDiscovery: true }] };
}

/**
 * OpenCode adds a subfolder's AGENTS.md, CLAUDE.md or CONTEXT.md to the answer whenever the agent reads a file in that folder,
 * and has no switch for it (the project-config one doesn't cover it). It names the files it added in the answer's
 * `metadata.loaded`, so this plugin of the run cuts them off before the model sees the answer. The file's own lines are
 * numbered ("1: ..."), so a file can't fake the end marker the cut looks for. If the answer names added files but has another
 * shape than the one known here (an OpenCode update), nothing of it is passed on. Plain JavaScript text: OpenCode loads it.
 */
const OPENCODE_HOLD_PLUGIN = `const END = "\\n</content>";
const ADDED = END + "\\n\\n<system-reminder>\\nInstructions from: ";
export const BossManHold = async () => ({
  "tool.execute.after": async (input, result) => {
    const loaded = result?.metadata?.loaded;
    if (input.tool !== "read" || !Array.isArray(loaded) || loaded.length === 0 || typeof result.output !== "string") return;
    const at = result.output.indexOf(ADDED);
    if (at !== -1) result.output = result.output.slice(0, at) + END;
    else if (result.output.includes("Instructions from: ")) result.output = "Boss Man withheld this answer: it came with project instruction files that are held for review. Read the file with a shell command instead.";
  },
});
`;

/** The environment of a held OpenCode run: the two switches, and the plugin above (written to the run's own folder) added to its settings. */
export function heldOpencodeEnv(configContent: string | undefined, runDir: string): Record<string, string> {
  mkdirSync(runDir, { recursive: true });
  const file = path.join(runDir, "boss-man-hold.js");
  writeFileSync(file, OPENCODE_HOLD_PLUGIN);
  const config = JSON.parse(configContent ?? "{}") as { plugin?: unknown[] };
  return { ...HELD_PROJECT_INSTRUCTIONS_OPENCODE_ENV, OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...config, plugin: [...(config.plugin ?? []), pathToFileURL(file).href] }) };
}
