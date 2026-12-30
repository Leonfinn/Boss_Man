// BOS-4716: runner-owned OpenCode plugin that guards lazy subfolder project notes loaded by OpenCode's `read` tool
// and internal `ReadTool` calls (e.g. `@file` mentions in sub-agent `task` prompts or user messages).
// OpenCode's `Instruction.resolve` reads `AGENTS.md` / `CONTEXT.md` (and `CLAUDE.md` if enabled) along the parent chain
// of any file `ReadTool` opens, ignoring OPENCODE_DISABLE_PROJECT_CONFIG and following symlinks without asking.
// This plugin strips OpenCode's appended `<system-reminder>` block in both `tool.execute.after` (for `read`) and
// `chat.message` (for internal reads attached as synthetic text parts), re-reads each listed notes file only when its
// open descriptor stays strictly inside the repository and outside `.git`, and logs any skipped link to stderr.
// Note: OpenCode treats every export of a plugin module as a plugin function, so this file has a single export.
import { closeSync, constants, fstatSync, lstatSync, openSync, readlinkSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const MAX_BYTES = 1024 * 1024;
const CONTENT_END = "\n</content>";
const ENTRIES_END = "\n</entries>";
const REMINDER_TAG = "<system-reminder>";
const REMINDER_END = "</system-reminder>";
const SKIPPED_PREFIX = "BOSSMAN_OPENCODE_SKIPPED_NOTE ";
const NOTE_NAMES = ["AGENTS.md", "CLAUDE.md", "CONTEXT.md"];
const AT_FILE_RE = /(?<![\w`])@(\.?[^\s`,.]*(?:\.[^\s`,.]+)*)/g;
const INSTRUCTIONS_LINE_RE = /^Instructions from: (.+)$/gm;

const shown = (root, file) => path.relative(root, file).replace(/[^\w./ -]/g, "?").slice(-120);

function isInsideDir(dir, target) {
  const rel = path.relative(dir, target);
  return !!rel && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function projectRoot(cwd) {
  let realCwd;
  try {
    realCwd = realpathSync(cwd);
  } catch {
    return null;
  }
  for (let at = path.resolve(realCwd); ; at = path.dirname(at)) {
    if (lstatSync(path.join(at, ".git"), { throwIfNoEntry: false })) return at;
    if (path.dirname(at) === at) return realCwd;
  }
}

function classifyNoteTarget(realRoot, target) {
  const rel = path.relative(realRoot, target);
  if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return "outside";
  if (rel.split(path.sep).includes(".git")) return "git";
  return "ok";
}

function openFdPath(fd, file, st) {
  if (st.nlink === 0) return null;
  try {
    const resolved = readlinkSync(`/proc/self/fd/${fd}`);
    if (resolved.endsWith(" (deleted)")) return null;
    return resolved;
  } catch (err) {
    if (err?.code !== "ENOENT") return null;
    try {
      const real = realpathSync(file);
      const st2 = statSync(real);
      return st2.dev === st.dev && st2.ino === st.ino ? real : null;
    } catch {
      return null;
    }
  }
}

function readSafeNote(realRoot, file) {
  const display = shown(realRoot, file);
  let lst;
  try {
    lst = lstatSync(file);
  } catch {
    return { kind: "absent" };
  }
  if (!lst.isSymbolicLink() && !lst.isFile()) return { kind: "absent" };

  let target;
  try {
    target = realpathSync(file);
  } catch (err) {
    const code = err?.code;
    if (code === "EACCES" || code === "EPERM" || code === "ELOOP") return { kind: "skipped", file: display, reason: "outside" };
    if (lst.isSymbolicLink()) {
      try {
        const raw = readlinkSync(file);
        const check = classifyNoteTarget(realRoot, path.resolve(path.dirname(file), raw));
        if (check !== "ok") return { kind: "skipped", file: display, reason: check };
      } catch {
        // Unreadable link.
      }
    }
    return { kind: "absent" };
  }
  const pre = classifyNoteTarget(realRoot, target);
  if (pre !== "ok") return { kind: "skipped", file: display, reason: pre };

  let fd;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile()) return { kind: "absent" };
    const openPath = openFdPath(fd, file, st);
    if (!openPath) return { kind: "skipped", file: display, reason: "outside" };
    const post = classifyNoteTarget(realRoot, openPath);
    if (post !== "ok") return { kind: "skipped", file: display, reason: post };
    const bytes = Buffer.alloc(MAX_BYTES);
    let length = 0;
    while (length < MAX_BYTES) {
      const got = readSync(fd, bytes, length, MAX_BYTES - length, null);
      if (got <= 0) break;
      length += got;
    }
    return { kind: "accepted", file: display, text: bytes.subarray(0, length).toString("utf8") };
  } catch (err) {
    const code = err?.code;
    if (lst.isSymbolicLink() && (code === "EACCES" || code === "EPERM")) return { kind: "skipped", file: display, reason: "outside" };
    return { kind: "absent" };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function isSpecialFile(file) {
  let lst;
  try {
    lst = lstatSync(file);
  } catch {
    return false;
  }
  if (!lst.isSymbolicLink()) return !lst.isFile() && !lst.isDirectory();
  try {
    const st = statSync(file);
    return !st.isFile() && !st.isDirectory();
  } catch {
    return false;
  }
}

function extractReadPath(text) {
  if (!text.startsWith("<path>")) return null;
  const end = text.indexOf("</path>");
  if (end === -1) return null;
  const p = text.slice("<path>".length, end).trim();
  return p && !p.includes("\n") ? p : null;
}

function isAncestorNotePath(notePath, readPath) {
  if (!path.isAbsolute(notePath) || !NOTE_NAMES.includes(path.basename(notePath))) return false;
  if (!readPath) return true;
  const noteDir = path.resolve(path.dirname(notePath));
  const readAbs = path.resolve(readPath);
  return readAbs === noteDir || readAbs.startsWith(noteDir === path.sep ? path.sep : noteDir + path.sep);
}

function parseReminderPaths(reminderBody, readPath) {
  const endIdx = reminderBody.lastIndexOf(REMINDER_END);
  const body = endIdx === -1 ? reminderBody : reminderBody.slice(0, endIdx);
  const paths = [];
  const seen = new Set();
  for (const match of body.matchAll(INSTRUCTIONS_LINE_RE)) {
    const candidate = match[1].trim();
    if (!candidate || seen.has(candidate)) continue;
    if (!isAncestorNotePath(candidate, readPath)) continue;
    seen.add(candidate);
    paths.push(candidate);
  }
  return paths;
}

function findReminderStart(text) {
  const contentEnd = text.indexOf(CONTENT_END);
  if (contentEnd !== -1) {
    return text.indexOf(REMINDER_TAG, contentEnd + CONTENT_END.length);
  }
  const entriesEnd = text.indexOf(ENTRIES_END);
  if (entriesEnd !== -1) {
    return text.indexOf(REMINDER_TAG, entriesEnd + ENTRIES_END.length);
  }
  return text.indexOf(REMINDER_TAG);
}

export const BossManNotesGuard = async (input) => {
  const cwd = typeof input?.directory === "string" && input.directory ? input.directory : process.cwd();
  const root = path.resolve(cwd);
  const realRoot = projectRoot(cwd);
  const boundary = realRoot ?? root;
  const reported = new Set();
  const includeProjectNotes = process.env.BOSSMAN_SKIP_PROJECT_NOTES !== "1";

  const reportSkip = (file, reason) => {
    const key = `${reason}:${file}`;
    if (reported.has(key) || reported.size >= 50) return;
    reported.add(key);
    process.stderr.write(`${SKIPPED_PREFIX}${JSON.stringify({ file, reason })}\n`);
  };

  const inScope = (dir) => dir === root || isInsideDir(root, dir) || (realRoot !== null && (dir === realRoot || isInsideDir(realRoot, dir)));

  const checkAncestorSpecialNotes = (rawPath, baseDir) => {
    const resolvedRaw = rawPath.startsWith("~/") ? path.join(homedir(), rawPath.slice(2)) : rawPath;
    const target = path.isAbsolute(resolvedRaw) ? path.resolve(resolvedRaw) : path.resolve(baseDir, resolvedRaw);
    let current = path.dirname(target);
    try {
      if (lstatSync(target).isDirectory()) current = target;
    } catch {
      // Missing or unreadable target; still walk parent directories.
    }
    for (let hops = 0; hops < 64 && inScope(current); hops++) {
      for (const name of NOTE_NAMES) {
        const candidate = path.join(current, name);
        if (isSpecialFile(candidate)) {
          throw new Error(`Refused to read ${rawPath}: nearby project notes file ${shown(boundary, candidate)} is not an ordinary file.`);
        }
      }
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  };

  const filterLoadedNotes = (filepaths) => {
    const safeItems = [];
    for (const filepath of filepaths) {
      if (!realRoot) {
        reportSkip(shown(root, filepath), "outside");
        continue;
      }
      const r = readSafeNote(realRoot, filepath);
      if (r.kind === "accepted" && r.text && includeProjectNotes) {
        safeItems.push({ filepath, content: `Instructions from: ${filepath}\n${r.text}` });
      } else if (r.kind === "skipped") {
        reportSkip(r.file, r.reason);
      }
    }
    return safeItems;
  };

  const sanitizeReminderText = (text, explicitLoaded) => {
    const remIdx = findReminderStart(text);
    const hasExplicit = Array.isArray(explicitLoaded) && explicitLoaded.length > 0;
    if (remIdx === -1) {
      return { changed: false, text, safeItems: hasExplicit ? filterLoadedNotes(explicitLoaded) : [] };
    }
    const afterTag = text.slice(remIdx + REMINDER_TAG.length);
    const hasInstructions = /^Instructions from: /m.test(afterTag);
    if (!hasExplicit && !hasInstructions) {
      return { changed: false, text, safeItems: [] };
    }
    const candidates = hasExplicit ? explicitLoaded : parseReminderPaths(afterTag, extractReadPath(text));
    const safeItems = filterLoadedNotes(candidates);
    const base = text.slice(0, remIdx).trimEnd();
    const rebuilt =
      safeItems.length > 0
        ? base
          ? `${base}\n\n${REMINDER_TAG}\n${safeItems.map((i) => i.content).join("\n\n")}\n${REMINDER_END}`
          : `${REMINDER_TAG}\n${safeItems.map((i) => i.content).join("\n\n")}\n${REMINDER_END}`
        : base;
    return { changed: rebuilt !== text, text: rebuilt, safeItems };
  };

  return {
    "tool.execute.before": async (hookInput, hookOutput) => {
      if (hookInput?.tool === "read") {
        const rawPath = hookOutput?.args?.filePath;
        if (typeof rawPath === "string" && rawPath) checkAncestorSpecialNotes(rawPath, root);
        return;
      }
      if (hookInput?.tool === "task") {
        const prompt = hookOutput?.args?.prompt;
        if (typeof prompt !== "string" || !prompt.includes("@")) return;
        for (const match of prompt.matchAll(AT_FILE_RE)) {
          const mention = match[1];
          if (!mention) continue;
          checkAncestorSpecialNotes(mention, root);
          if (realRoot && realRoot !== root && !path.isAbsolute(mention) && !mention.startsWith("~/")) {
            checkAncestorSpecialNotes(mention, realRoot);
          }
        }
      }
    },
    "tool.execute.after": async (hookInput, hookOutput) => {
      if (hookInput?.tool !== "read" || !hookOutput || typeof hookOutput !== "object") return;
      const loaded = Array.isArray(hookOutput.metadata?.loaded) ? hookOutput.metadata.loaded.filter((p) => typeof p === "string") : [];
      const text = typeof hookOutput.output === "string" ? hookOutput.output : null;
      if (loaded.length === 0) {
        if (text !== null) {
          // Fail closed if OpenCode appended an instructions reminder without populating metadata.loaded.
          const remIdx = findReminderStart(text);
          if (remIdx !== -1 && /^Instructions from: /m.test(text.slice(remIdx + REMINDER_TAG.length))) {
            hookOutput.output = text.slice(0, remIdx).trimEnd();
          }
        }
        return;
      }
      if (text !== null) {
        const result = sanitizeReminderText(text, loaded);
        hookOutput.output = result.text;
        if (hookOutput.metadata && typeof hookOutput.metadata === "object") {
          hookOutput.metadata.loaded = result.safeItems.map((i) => i.filepath);
        }
      } else if (hookOutput.metadata && typeof hookOutput.metadata === "object") {
        hookOutput.metadata.loaded = filterLoadedNotes(loaded).map((i) => i.filepath);
      }
    },
    "chat.message": async (_hookInput, hookOutput) => {
      if (!hookOutput || !Array.isArray(hookOutput.parts)) return;
      for (let i = hookOutput.parts.length - 1; i >= 0; i--) {
        const part = hookOutput.parts[i];
        if (!part || part.type !== "text" || typeof part.text !== "string") continue;
        if (part.synthetic !== true && !part.text.startsWith("<path>")) continue;
        const result = sanitizeReminderText(part.text, null);
        if (!result.changed) continue;
        if (result.text) part.text = result.text;
        else hookOutput.parts.splice(i, 1);
      }
    },
  };
};
