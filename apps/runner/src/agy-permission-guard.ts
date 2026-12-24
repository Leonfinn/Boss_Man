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
// write, delete, move or search whose path can't be found or resolved is refused too. The text an edit replaces is no path: it is
// left out, so ordinary edits go on. Nothing here is a card: a company rule or an approval never sees these requests, so none can
// let one through.
//
// What agy 1.5.23 asks for (measured with made-up logins): run_command, call_mcp_tool, run_workflow and generate_image ask, from a
// subagent or a swarm worker too. read_file asks except for a file in the work folder or $TMPDIR; write_file and edit_file ask
// except for one in $TMPDIR. agy follows links before it decides that, so a link there to the tool-server logins does ask, naming
// the real file, and one to the sign-in agy refuses by itself. search_web, read_resource (its address goes to the tool server,
// also a file:// one), swarm, manage_task and send_message don't ask, and none of them opens a file on this machine. It offers no
// tool that searches or lists files.
//
// What it can't see: a link changed between this check and agy opening the file (BOS-4685), and a hard link to a protected file,
// which has no other name to follow. With the fence on a command can't make one (agy-command-fence.test.ts); with it off a command
// can read the file anyway.
import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import path from "node:path";
import { agyBrainDir } from "./agy-command-fence.js";

/** `name` is agy's own name for the tool ("run_workflow"); the title is written for people and holds the text of a command. */
export type AgyPermissionRequest = { name?: string | null; title?: string | null; kind?: string | null; rawInput?: unknown; locations?: Array<{ path?: unknown }> | null };
export type AgyGuardVerdict = { refuse: false } | { refuse: true; reason: string };

/** Kinds whose request is about a file: one with no path the guard can resolve is refused. */
const FILE_KINDS = new Set(["read", "edit", "write", "delete", "move", "search"]);
/** rawInput keys that name a file or folder. */
const PATH_KEY = /path|file|dir|folder|target|source|dest|uri|from|^to$|cwd|location/i;
const MAX_FIELDS = 200;

/** A tool name without its punctuation and case: "run_workflow", "default_api:RunWorkflow". */
const bare = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
const inside = (p: string, dir: string) => p === dir || p.startsWith(dir.endsWith("/") ? dir : `${dir}/`);

/**
 * Resolves `p` the way the kernel would, one part at a time: a link is followed where it stands (so `link/..` is the link's
 * target's parent, not the link's), and once a part doesn't exist the rest is joined as written. A path that enters /proc stops
 * there: what lies below (self, fd, cwd) is a different file for agy than for the runner. Null when it can't be worked out.
 */
export function resolveLikeKernel(p: string, cwd: string): string | null {
  let rest = (path.isAbsolute(p) ? p : `${cwd}/${p}`).split("/").filter(Boolean);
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
    if (next === "/proc") return next;
    let st;
    try {
      st = lstatSync(next, { throwIfNoEntry: false });
    } catch {
      return null; // EACCES, ELOOP, ENAMETOOLONG: unknown, so refused by the caller
    }
    // Nothing more exists below: the rest is only names (".." among them taken as written).
    if (!st) return path.resolve(next, ...rest);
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

/** Strings in rawInput under a key that names a path. `tooMany`: the input holds more than this looks at, so some may be missed. */
function pathFields(raw: unknown): { paths: string[]; tooMany: boolean } {
  const paths: string[] = [];
  let seen = 0;
  let tooMany = false;
  const walk = (v: unknown, key: string, depth: number) => {
    if (v === null || v === undefined || tooMany) return;
    if (++seen > MAX_FIELDS || depth > 6) {
      tooMany = true;
      return;
    }
    if (typeof v === "string") {
      const s = v.trim();
      if (!PATH_KEY.test(key) || !s) return;
      if (!s.startsWith("file://")) return void paths.push(s);
      const plain = s.slice("file://".length);
      paths.push(plain);
      try {
        paths.push(decodeURIComponent(plain));
      } catch {
        // not an encoded address: as written is all it can mean
      }
    } else if (Array.isArray(v)) for (const x of v) walk(x, key, depth + 1);
    else if (typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, k, depth + 1);
  };
  walk(raw, "", 0);
  return { paths, tooMany };
}

/**
 * The request's input without the text an edit replaces. agy's edit_file names its file in `Path`; its `Target` is text already in
 * that file ({ Path, Target, Replacement }, or { Path, Edits: [{ Target, Replacement }] }), however much it looks like a path. Any
 * other tool's `Target` is still checked as one; when agy sends no tool name, so is a `Target` with no `Replacement` beside it.
 */
function withoutEditText(req: AgyPermissionRequest): unknown {
  const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
  const named = req.name ? bare(req.name).endsWith("editfile") : undefined;
  if (named === false || (named === undefined && !/^(edit|write)$/i.test(req.kind ?? "")) || !isObject(req.rawInput)) return req.rawInput;
  const strip = (o: Record<string, unknown>) => {
    if (typeof o.Target !== "string" || (!named && typeof o.Replacement !== "string")) return o;
    return Object.fromEntries(Object.entries(o).filter(([k, v]) => !((k === "Target" || k === "Replacement") && typeof v === "string")));
  };
  const input = strip(req.rawInput);
  if (!Array.isArray(input.Edits)) return input;
  // An edit with nothing left is dropped, so a long list of ordinary edits isn't "too long to check".
  return { ...input, Edits: input.Edits.map((e) => (isObject(e) ? strip(e) : e)).filter((e) => !isObject(e) || Object.keys(e).length > 0) };
}

/** agy names the file in the title:"File ../gemini/config/mcp_config.json" (BOS-4451), sometimes with a line range after it. */
function titlePath(title: string | null | undefined): string | null {
  const m = /^\s*(?:file|read|edit|write|view|create|delete|move|search)\w*\s+(.+?)\s*$/i.exec(title ?? "");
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

/**
 * Whether this is agy's run_workflow. Its own tool name decides. Without one the title does ("Run run_workflow"), except for a
 * shell command, whose title is the command itself (`grep run_workflow` is an ordinary search).
 */
function isWorkflow(req: AgyPermissionRequest): boolean {
  if (req.name) return bare(req.name).endsWith("runworkflow");
  const command = typeof req.rawInput === "object" && req.rawInput !== null && typeof (req.rawInput as Record<string, unknown>).CommandLine === "string";
  return !command && bare(req.title ?? "").includes("runworkflow");
}

/** run.home: agy's HOME in this run, for a path written with "~". */
export function agyPermissionGuard(req: AgyPermissionRequest, run: { agyDir: string; cwd: string; home?: string }): AgyGuardVerdict {
  if (isWorkflow(req)) return { refuse: true, reason: "run_workflow runs agy's own Python outside the command fence, so Boss Man always refuses it on Google runs" };

  let agyDirs = [path.resolve(run.agyDir)];
  try {
    agyDirs = [...new Set([...agyDirs, realpathSync(run.agyDir)])];
  } catch {
    // The run's folder is gone (the run is ending): the lexical form still guards.
  }
  const protectedPath = (p: string) => inside(p, "/proc") || agyDirs.some((d) => inside(p, d) && !inside(p, agyBrainDir(d)));

  const kind = (req.kind ?? "").toLowerCase();
  // A command or a tool server's call opens nothing in agy itself: a value there that only looks like a path is no reason to refuse.
  const mustResolve = kind !== "execute";
  const { paths, tooMany } = pathFields(withoutEditText(req));
  if (tooMany && mustResolve) return { refuse: true, reason: "this tool's request is too long for Boss Man to check which files it names, so it is refused on Google runs" };
  const fromTitle = FILE_KINDS.has(kind) || !kind ? titlePath(req.title) : null;
  const candidates = [...paths, ...(req.locations ?? []).map((l) => l?.path).filter((v): v is string => typeof v === "string" && !!v), ...(fromTitle ? [fromTitle] : [])];
  for (const c of candidates) {
    for (const f of forms(c, run.cwd, run.home)) {
      if (f === null) {
        if (mustResolve) return { refuse: true, reason: "the file this tool names couldn't be resolved, so Boss Man refuses it on Google runs" };
      } else if (protectedPath(f)) return { refuse: true, reason: "this tool names the run's Google sign-in or tool-server config folder (or /proc), which Boss Man keeps from the agent" };
    }
  }
  if (FILE_KINDS.has(kind) && candidates.length === 0) return { refuse: true, reason: "this file tool names no file Boss Man can check, so it is refused on Google runs" };
  return { refuse: false };
}
