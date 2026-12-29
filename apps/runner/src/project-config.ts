// BOS-4629: what a project folder holds for Codex and OpenCode. A run takes no settings from it.
// This reads files the project wrote, outside the fence: it says which file, never what is in it.
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

const MAX_BYTES = 1024 * 1024;
const BYTE_ORDER_MARK = 0xfeff;
// Unicode line and paragraph separators: whether they end a comment differs between readers.
const ODD_BREAKS = [String.fromCharCode(0x2028), String.fromCharCode(0x2029)];

/** The run folder and each folder above it up to the repository's root (or the top of the disk when there is none). */
function foldersUp(cwd: string): { folders: string[]; repository: boolean } {
  const folders: string[] = [];
  for (let at = path.resolve(cwd); ; at = path.dirname(at)) {
    folders.push(at);
    if (lstatSync(path.join(at, ".git"), { throwIfNoEntry: false })) return { folders, repository: true };
    if (path.dirname(at) === at) return { folders, repository: false };
  }
}

const gone = (err: unknown) => ["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "");

function isFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

type Finding = "add-on" | "unread" | null;

/** OpenCode reads JSON with comments and trailing commas; anything it might read another way counts as unread. */
function declaresAddOn(text: string): Finding {
  const body = text.charCodeAt(0) === BYTE_ORDER_MARK ? text.slice(1) : text;
  if (ODD_BREAKS.some((mark) => body.includes(mark))) return "unread";
  // The closing quote is optional so a match never fails after an opening one; without that, an unclosed string is
  // rescanned from each of its quotes and holds the runner for minutes. JSON.parse still rejects it.
  const string = /"[^"\\\r\n]*(?:\\.[^"\\\r\n]*)*"?/.source;
  const json = body
    .replace(new RegExp(`(${string})|//[^\\r\\n]*|/\\*[\\s\\S]*?(?:\\*/|$)`, "g"), (_m, kept: string | undefined) => kept ?? " ")
    .replace(new RegExp(`(${string})|,(?=\\s*[}\\]])`, "g"), (_m, kept: string | undefined) => kept ?? "");
  if (!json.trim()) return null;
  let odd = false;
  const doc: unknown = JSON.parse(json, (key, value: unknown) => {
    // OpenCode's reader would make this the object's prototype, and take settings from it.
    if (key === "__proto__") odd = true;
    return value;
  });
  if (odd) return "unread";
  if (!doc || typeof doc !== "object") return null;
  const listed = ["plugin", "plugins"].map((key) => (doc as Record<string, unknown>)[key]);
  return listed.some((v) => v !== undefined && !(Array.isArray(v) && v.length === 0)) ? "add-on" : null;
}

/** The file's text, or null past `max` bytes. A kernel file reports size 0, so only the read itself can tell. */
function textUpTo(fd: number, max: number): string | null {
  const bytes = Buffer.alloc(max + 1);
  let length = 0;
  for (let got = 1; got > 0 && length <= max; length += got) got = readSync(fd, bytes, length, bytes.length - length, null);
  return length > max ? null : bytes.toString("utf8", 0, length);
}

function readConfig(file: string): Finding {
  let fd: number | undefined;
  try {
    // Non-blocking, so a named pipe left in the project can't hold the runner.
    fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
    if (!fstatSync(fd).isFile()) return "unread";
    const text = textUpTo(fd, MAX_BYTES);
    return text === null ? "unread" : declaresAddOn(text);
  } catch (err) {
    return gone(err) ? null : "unread";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** A file OpenCode would load as a plugin from this folder. */
function pluginFile(folder: string): { file: string; why: "add-on" | "unread" } | null {
  for (const name of ["plugin", "plugins"]) {
    const dir = path.join(folder, ".opencode", name);
    try {
      for (const entry of readdirSync(dir).sort()) {
        if (/\.(js|ts)$/.test(entry) && isFile(path.join(dir, entry))) return { file: path.join(dir, entry), why: "add-on" };
      }
    } catch (err) {
      if (!gone(err)) return { file: dir, why: "unread" };
    }
  }
  return null;
}

// A file name is the project's text: only plain characters go into a message.
const shown = (root: string, file: string) => path.relative(root, file).replace(/[^\w./ -]/g, "?").slice(-120);

/**
 * Why OpenCode must not start in this folder, or null. OpenCode has a second settings reader that ignores
 * OPENCODE_DISABLE_PROJECT_CONFIG and runs a project's plugins inside itself, with no ask.
 */
export function opencodeAddOnRefusal(cwd: string): string | null {
  let real = cwd;
  try {
    real = realpathSync(cwd);
  } catch {
    // Not there yet: only the path as given exists.
  }
  for (const start of new Set([path.resolve(cwd), real])) {
    const { folders } = foldersUp(start);
    const root = folders.at(-1)!;
    for (const folder of folders) {
      const configs = ["opencode.json", "opencode.jsonc", ".opencode/opencode.json", ".opencode/opencode.jsonc"].map((name) => path.join(folder, name));
      const found = configs.map((file) => ({ file, why: readConfig(file) })).find((c) => c.why) ?? pluginFile(folder);
      if (!found) continue;
      const file = shown(root, found.file);
      return found.why === "add-on"
        ? `OpenCode didn't start: this project has its own OpenCode add-on (${file}), which would run inside OpenCode without asking you. Remove it, or give this work to an agent on another program.`
        : `OpenCode didn't start: Boss Man couldn't read ${file} with certainty, and it could add code that runs inside OpenCode without asking you. Fix or remove it, or give this work to an agent on another program.`;
    }
  }
  return null;
}

/** The project's instruction files, the ones OpenCode reads itself when project settings are on. */
function instructionFiles(cwd: string): string[] {
  for (const name of ["AGENTS.md", "CONTEXT.md"]) {
    const found = foldersUp(cwd).folders.map((folder) => path.join(folder, name)).filter(isFile);
    if (found.length) return found;
  }
  return [];
}

/** The run's OpenCode settings with the project's instruction files named, since the switch stops OpenCode finding them. */
export function withProjectInstructions(settings: string, cwd: string): string {
  const files = instructionFiles(cwd);
  if (!files.length) return settings;
  const parsed = JSON.parse(settings) as { instructions?: unknown };
  return JSON.stringify({ ...parsed, instructions: [...(Array.isArray(parsed.instructions) ? parsed.instructions : []), ...files] });
}

/**
 * BOS-4253 (trim 2 from BOS-3708): glob patterns passed to Claude Code's `claudeMdExcludes` setting
 * for non-code roles and review wakes. Stops Claude Code from loading the repository's developer hand-in
 * files (CLAUDE.md, CLAUDE.local.md, .claude/CLAUDE.md, .claude/rules/**) while keeping `settingSources`
 * untouched so skills supplied via `additionalDirectories` still load.
 */
export const CLAUDE_MD_EXCLUDES: readonly string[] = [
  "**/CLAUDE.md",
  "**/CLAUDE.local.md",
  "**/.claude/CLAUDE.md",
  "**/.claude/rules/**",
];

const SETTINGS = {
  codex: [".codex/config.toml", ".codex/hooks.json", ".codex/rules"],
  opencode: ["opencode.json", "opencode.jsonc", ".opencode"],
};

// Only for the note, so a path that can't be looked at (.codex as a plain file or a link to itself) counts as absent.
// So does an empty folder: the run-start reset leaves one when it removes a planted add-on (BOS-4417).
function listed(file: string): boolean {
  try {
    return !lstatSync(file).isDirectory() || readdirSync(file).length > 0;
  } catch {
    return false;
  }
}

/** One run-log line when the project holds settings the program was told not to load. */
export function unloadedSettingsNote(kind: "codex" | "opencode", cwd: string): string | null {
  const { folders, repository } = foldersUp(cwd);
  const inProject = repository ? folders : folders.slice(0, 1);
  const root = inProject.at(-1)!;
  const found = inProject.flatMap((folder) => SETTINGS[kind].map((name) => path.join(folder, name))).filter(listed);
  if (!found.length) return null;
  const program = kind === "codex" ? "Codex" : "OpenCode";
  return `This project has its own ${program} settings (${found.map((file) => shown(root, file)).join(", ")}). They were not loaded: a run uses only your settings and Boss Man's.`;
}
