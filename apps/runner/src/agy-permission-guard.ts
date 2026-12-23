// BOS-4549: the Google run's own tools that don't go through a shell, refused by the runner before any rule or person sees them.
//
// The command fence (agy-command-fence.ts) covers shell commands only. agy's other tools run inside agy itself, in the run's
// outer fence, which grants the run's agy folder:
//   - `read_file` on `gemini/config/mcp_config.json` (the tool-server logins) is not blocked by agy; it asks with kind "read",
//     which the server's built-in read rule allows (BOS-4451). agy blocks its own sign-in file only while it runs without
//     --dangerously-skip-permissions, which Boss Man never passes (antigravity.ts);
//   - `run_workflow` runs agy's own bundled python3 straight from agy, outside PATH and any shell, and read the sign-in copy in
//     BOS-4451's probe. It asks with kind "other".
// So, on every Antigravity run (fence on or off): run_workflow is refused, and so is any request naming a path that resolves,
// after links and "..", into the run's agy folder (apart from brain/, which commands may use) or into /proc. A file read, edit,
// write, delete or move whose path can't be found or resolved is refused too. Nothing here is a card: a company rule or an
// approval never sees these requests, so none can let one through.
import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import path from "node:path";
import { agyBrainDir } from "./agy-command-fence.js";

export type AgyPermissionRequest = { title?: string | null; kind?: string | null; rawInput?: unknown; locations?: Array<{ path?: unknown }> | null };
export type AgyGuardVerdict = { refuse: false } | { refuse: true; reason: string };

/** Kinds whose request is about a file: one with no path the guard can resolve is refused. */
const FILE_KINDS = new Set(["read", "edit", "write", "delete", "move"]);
const WORKFLOW = /run[_\s-]?workflow/i;
/** rawInput keys that name a file or folder. */
const PATH_KEY = /path|file|dir|folder|target|source|dest|uri|from|^to$|cwd|location/i;

const inside = (p: string, dir: string) => p === dir || p.startsWith(dir.endsWith("/") ? dir : `${dir}/`);

/**
 * Resolves `p` the way the kernel would, one part at a time: a link is followed where it stands (so `link/..` is the link's
 * target's parent, not the link's), and once a part doesn't exist the rest is joined as written. Null when it can't be worked out.
 */
export function resolveLikeKernel(p: string, cwd: string): string | null {
  let rest = (path.isAbsolute(p) ? p : path.join(cwd, p)).split("/").filter(Boolean);
  let at = "/";
  let hops = 0;
  while (rest.length) {
    const part = rest.shift()!;
    if (part === ".") continue;
    if (part === "..") {
      at = path.dirname(at);
      continue;
    }
    const next = path.join(at, part);
    let st;
    try {
      st = lstatSync(next, { throwIfNoEntry: false });
    } catch {
      return null; // EACCES, ELOOP, ENAMETOOLONG: unknown, so refused by the caller
    }
    if (!st) {
      // Nothing more exists below: the rest is only names (".." among them taken as written).
      return path.resolve(next, ...rest);
    }
    if (st.isSymbolicLink()) {
      if (++hops > 40) return null;
      let target: string;
      try {
        target = readlinkSync(next);
      } catch {
        return null;
      }
      rest = [...target.split("/").filter(Boolean), ...rest];
      if (path.isAbsolute(target)) at = "/";
      continue;
    }
    at = next;
  }
  return at;
}

/** Strings in rawInput under a key that names a path (bounded: a request carries a few fields). */
function pathFields(raw: unknown, out: string[] = [], depth = 0, key = ""): string[] {
  if (out.length > 50 || depth > 6 || raw === null || raw === undefined) return out;
  if (typeof raw === "string") {
    if (PATH_KEY.test(key) && raw.trim()) out.push(raw.trim().replace(/^file:\/\//, ""));
  } else if (Array.isArray(raw)) for (const v of raw.slice(0, 50)) pathFields(v, out, depth + 1, key);
  else if (typeof raw === "object") for (const [k, v] of Object.entries(raw as Record<string, unknown>).slice(0, 50)) pathFields(v, out, depth + 1, k);
  return out;
}

/** agy names the file in the title: "File ../gemini/config/mcp_config.json" (BOS-4451), sometimes with a line range after it. */
function titlePath(title: string | null | undefined): string | null {
  const m = /^\s*(?:file|read|edit|write|view|create|delete|move)\w*\s+(.+?)\s*$/i.exec(title ?? "");
  if (!m) return null;
  return m[1]!.replace(/^["'`]|["'`]$/g, "").replace(/(?::\d+(?:-\d+)?|\s+\(.*\))$/, "");
}

/** Every resolved form of a candidate path: as written (lexical) and as the kernel would follow it. */
function forms(p: string, cwd: string, home: string | undefined): Array<string | null> {
  if (p === "~" || p.startsWith("~/")) {
    if (!home) return [null];
    p = path.join(home, p.slice(1));
  }
  return [path.resolve(cwd, p), resolveLikeKernel(p, cwd)];
}

/** run.home: agy's HOME in this run, for a path written with "~". */
export function agyPermissionGuard(req: AgyPermissionRequest, run: { agyDir: string; cwd: string; home?: string }): AgyGuardVerdict {
  const raw = req.rawInput;
  const rawName = typeof raw === "object" && raw !== null ? [(raw as Record<string, unknown>).name, (raw as Record<string, unknown>).tool, (raw as Record<string, unknown>).toolName].filter((v) => typeof v === "string").join(" ") : "";
  if (WORKFLOW.test(req.title ?? "") || WORKFLOW.test(rawName)) return { refuse: true, reason: "run_workflow runs agy's own Python outside the command fence, so Boss Man always refuses it on Google runs" };

  let agyDirs = [path.resolve(run.agyDir)];
  try {
    agyDirs = [...new Set([...agyDirs, realpathSync(run.agyDir)])];
  } catch {
    // The run's folder is gone (the run is ending): the lexical form still guards.
  }
  const protectedPath = (p: string) => p === "/proc" || inside(p, "/proc") || agyDirs.some((d) => inside(p, d) && !inside(p, agyBrainDir(d)));

  const kind = (req.kind ?? "").toLowerCase();
  const fromTitle = FILE_KINDS.has(kind) || !kind ? titlePath(req.title) : null;
  const candidates = [...pathFields(raw), ...(req.locations ?? []).map((l) => l?.path).filter((v): v is string => typeof v === "string" && !!v), ...(fromTitle ? [fromTitle] : [])];
  for (const c of candidates) {
    for (const f of forms(c, run.cwd, run.home)) {
      if (f === null) return { refuse: true, reason: "the file this tool names couldn't be resolved, so Boss Man refuses it on Google runs" };
      if (protectedPath(f)) return { refuse: true, reason: "this tool names the run's Google sign-in or tool-server config folder (or /proc), which Boss Man keeps from the agent" };
    }
  }
  if (FILE_KINDS.has(kind) && candidates.length === 0) return { refuse: true, reason: "this file tool names no file Boss Man can check, so it is refused on Google runs" };
  return { refuse: false };
}
