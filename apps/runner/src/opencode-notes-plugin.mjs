// BOS-4716: runner-owned OpenCode plugin that guards lazy subfolder project notes loaded by OpenCode's `read` tool.
// OpenCode's `Instruction.resolve` reads `AGENTS.md` / `CONTEXT.md` (and `CLAUDE.md` if enabled) along the parent chain
// of any file the `read` tool opens, ignoring OPENCODE_DISABLE_PROJECT_CONFIG and following symlinks without asking.
// This plugin strips OpenCode's appended `<system-reminder>` block after `read`, re-reads each listed notes file only
// when its open descriptor stays strictly inside the repository and outside `.git`, and logs any skipped link to stderr.
// Note: OpenCode treats every export of a plugin module as a plugin function, so this file has a single export.
import { closeSync, constants, fstatSync, lstatSync, openSync, readlinkSync, readSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

const MAX_BYTES = 1024 * 1024;
const CONTENT_END = "\n</content>";
const REMINDER_MARKER = `${CONTENT_END}\n\n<system-reminder>\n`;
const SKIPPED_PREFIX = "BOSSMAN_OPENCODE_SKIPPED_NOTE ";
const NOTE_NAMES = ["AGENTS.md", "CLAUDE.md", "CONTEXT.md"];

const shown = (root, file) => path.relative(root, file).replace(/[^\w./ -]/g, "?").slice(-120);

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

export const BossManNotesGuard = async (input) => {
  const cwd = typeof input?.directory === "string" && input.directory ? input.directory : process.cwd();
  const root = path.resolve(cwd);
  const realRoot = projectRoot(cwd);
  const reported = new Set();

  const reportSkip = (file, reason) => {
    const key = `${reason}:${file}`;
    if (reported.has(key) || reported.size >= 50) return;
    reported.add(key);
    process.stderr.write(`${SKIPPED_PREFIX}${JSON.stringify({ file, reason })}\n`);
  };

  return {
    "tool.execute.before": async (hookInput, hookOutput) => {
      if (hookInput?.tool !== "read") return;
      const rawPath = hookOutput?.args?.filePath;
      if (typeof rawPath !== "string" || !rawPath) return;
      const target = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(root, rawPath);
      let current = path.dirname(target);
      for (let hops = 0; hops < 64 && current.startsWith(root) && current !== root; hops++) {
        for (const name of NOTE_NAMES) {
          const candidate = path.join(current, name);
          if (isSpecialFile(candidate)) {
            throw new Error(`Refused to read ${rawPath}: nearby project notes file ${shown(realRoot ?? root, candidate)} is not an ordinary file.`);
          }
        }
        const parent = path.dirname(current);
        if (parent === current) break;
        current = parent;
      }
    },
    "tool.execute.after": async (hookInput, hookOutput) => {
      if (hookInput?.tool !== "read" || !hookOutput || typeof hookOutput !== "object") return;
      const loaded = Array.isArray(hookOutput.metadata?.loaded) ? hookOutput.metadata.loaded.filter((p) => typeof p === "string") : [];
      const text = typeof hookOutput.output === "string" ? hookOutput.output : null;
      const markerIdx = text ? text.indexOf(REMINDER_MARKER) : -1;
      if (loaded.length === 0) {
        // Fail closed if OpenCode appended an instructions reminder without populating metadata.loaded.
        if (text && markerIdx !== -1 && text.slice(markerIdx + REMINDER_MARKER.length).startsWith("Instructions from: ")) {
          hookOutput.output = text.slice(0, markerIdx + CONTENT_END.length);
        }
        return;
      }

      const safeItems = [];
      for (const filepath of loaded) {
        if (!realRoot) {
          reportSkip(shown(root, filepath), "outside");
          continue;
        }
        const r = readSafeNote(realRoot, filepath);
        if (r.kind === "accepted" && r.text) {
          safeItems.push({ filepath, content: `Instructions from: ${filepath}\n${r.text}` });
        } else if (r.kind === "skipped") {
          reportSkip(r.file, r.reason);
        }
      }

      if (text !== null) {
        if (markerIdx !== -1) {
          const base = text.slice(0, markerIdx + CONTENT_END.length);
          hookOutput.output = safeItems.length > 0 ? `${base}\n\n<system-reminder>\n${safeItems.map((i) => i.content).join("\n\n")}\n</system-reminder>` : base;
        } else if (text.includes("<system-reminder>") && safeItems.length < loaded.length) {
          const remIdx = text.indexOf("<system-reminder>");
          const base = text.slice(0, remIdx).trimEnd();
          hookOutput.output = safeItems.length > 0 ? `${base}\n\n<system-reminder>\n${safeItems.map((i) => i.content).join("\n\n")}\n</system-reminder>` : base;
        }
      }
      if (hookOutput.metadata && typeof hookOutput.metadata === "object") {
        hookOutput.metadata.loaded = safeItems.map((i) => i.filepath);
      }
    },
  };
};
