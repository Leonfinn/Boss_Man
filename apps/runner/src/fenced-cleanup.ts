// BOS-4417 (security round 3): runs every run-start clean-up step that deletes, moves, rewrites or changes permissions
// inside an agent's home or a working copy in a child process fenced by Landlock to that folder alone.
//
// Why: a leftover process of the agent can swap a folder inside its home or copy for a symlink to another agent's files
// while the clean-up walks it. Running inside the kernel's Landlock fence (the same fence `remove-folder.ts` and
// `agent-history.ts` use) means the kernel refuses any read, write, move or delete outside that single root.
// Home clean-up and copy clean-up each get their own root (never both at once when separated), so a leftover process in a
// shared ticket copy cannot reach another agent's home either.
//
// Fail closed: when `runFencedCleanup` is called on a fenced runner, it NEVER falls back to running unfenced if the
// fenced child cannot start.
import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { removalRules } from "./agent-history.js";
import { APP_ROOT, fencedCommand, type FenceRules } from "./fence.js";
import { PlainGitError } from "./git-config-guard.js";
import type { ReviewedEntry, ReviewedFiles, SerializedConfigReset } from "./protected-files.js";

const CLEANUP_MAIN = fileURLToPath(new URL("./fenced-cleanup-main.ts", import.meta.url));
const CLEANUP_LOADER = fileURLToPath(new URL("./fenced-cleanup-loader.mjs", import.meta.url));
const DEFAULT_TIMEOUT_MS = 60_000;
const CLEAN_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

export type PrepareHomeOp = {
  kind: "prepareAndResetHome";
  home: string;
  /** Subfolders under `home` to clear of non-folders and create as real dirs (fenced runs). */
  dirs?: string[];
  /** When set (OpenCode runs), runs `prepareOpencodeConfigHome` inside the fence. */
  closeOpencodeConfig?: string;
  /** When set (fenced Claude runs with a workspace), links the project's shared memory folder inside the fence. */
  memoryLink?: { target: string; link: string };
  /** When set, runs the home half of `resetProtectedFiles` inside the fence. */
  reset?: {
    cwd: string;
    claudeConfigDir?: string;
    codexHome?: string;
    xdgConfigHome?: string;
    xdgDataHome?: string;
  };
  /** When set (OpenCode runs), runs `clearOpencodeStoreSettings` inside the fence. */
  opencodeStore?: { dataHome: string };
};

export type PrepareHomeResult = {
  dirsCleared: string[];
  opencodeConfig?: { removed: string[]; closed: boolean };
  removed: string[];
  opencodeStoreCleared: string[];
};

export type ResetCwdOp = {
  kind: "resetCwd";
  cwd: string;
  hasReviewed: boolean;
  pathEnv?: string;
};

export type ResetCwdResult = {
  removed: string[];
  config: SerializedConfigReset | null;
};

export class FencedCleanupError extends Error {}

export type CleanupOp =
  | PrepareHomeOp
  | ResetCwdOp
  | { kind: "clearOpencodeStore"; dataHome: string }
  | { kind: "writeSetAside"; dir: string; list: Record<string, ReviewedEntry | null> }
  | { kind: "removeNonDirs"; dir: string; rels: string[] }
  | { kind: "mendCopy"; dir: string; pathEnv?: string }
  | { kind: "removeIndex"; dir: string }
  | { kind: "openCopy"; dir: string }
  | { kind: "removeFile"; path: string };

export type MendCopyResult = {
  needsNewConfig: boolean;
  indexRemoved: boolean;
  indexIsFile: boolean;
};

/**
 * Landlock rules for the clean-up child: reuses `removalRules` (agent-history.ts / remove-folder.ts) for the base system
 * read-only paths, adds the runner install (`APP_ROOT`) read-only so Node/tsx can load the worker, and grants write access
 * ONLY to the requested root(s) (one agent home OR one working copy). Never grants /tmp, agentsRoot or workspacesRoot.
 */
export function cleanupFenceRules(rwRoots: string[]): FenceRules {
  if (!rwRoots.length) throw new Error("fenced clean-up requires at least one writable root");
  const base = removalRules(rwRoots[0]!);
  let execDir: string | null = null;
  try {
    execDir = path.dirname(realpathSync(process.execPath));
  } catch {
    execDir = path.dirname(process.execPath);
  }
  const uniq = (list: Array<string | null | undefined>) => [...new Set(list.filter((p): p is string => Boolean(p)).map((p) => path.resolve(p)))];
  return {
    ro: uniq([...base.ro, "/sbin", APP_ROOT, execDir]),
    rw: uniq(rwRoots),
    roFiles: [],
    rwFiles: ["/dev/null", "/dev/urandom", "/dev/random"],
  };
}

export type RunFencedCleanupOptions = {
  roots: string[];
  op: CleanupOp;
  reviewed?: ReviewedFiles;
  log?: (msg: string) => void;
  timeoutMs?: number;
  pathEnv?: string;
};

type ChildMessage =
  | { type: "log"; message: string }
  | { type: "rpc"; id: number; method: "reviewed.list"; paths: string[] }
  | { type: "rpc"; id: number; method: "reviewed.read"; oid: string }
  | { type: "done"; value: unknown }
  | { type: "error"; message: string; plainGit?: boolean };

/**
 * Runs one clean-up operation inside a Landlock-fenced child process restricted to `opts.roots`.
 * Never falls back to an unfenced run: if the fence helper or child cannot start or exits non-zero, this rejects.
 */
export function runFencedCleanup<T>(opts: RunFencedCleanupOptions): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const rules = cleanupFenceRules(opts.roots);
  const cmd = fencedCommand(rules, process.execPath, ["--no-warnings", "--experimental-transform-types", "--import", CLEANUP_LOADER, CLEANUP_MAIN]);
  const env: NodeJS.ProcessEnv = { PATH: opts.pathEnv || CLEAN_PATH };

  return new Promise<T>((resolve, reject) => {
    const child = spawn(cmd.bin, cmd.args, { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdoutBuf = "";
    let stderr = "";
    let hasDone = false;
    let doneValue: unknown;
    let childError: Error | null = null;
    let timedOut = false;
    let settled = false;

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      fn();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    timer.unref?.();

    const writeStdin = (payload: unknown) => {
      if (child.stdin.destroyed || child.stdin.writableEnded) return;
      try {
        child.stdin.write(`${JSON.stringify(payload)}\n`);
      } catch {
        // Child closed stdin early; close handler reports the failure.
      }
    };

    const handleMessage = (msg: ChildMessage) => {
      if (msg.type === "log") {
        opts.log?.(msg.message);
      } else if (msg.type === "done") {
        hasDone = true;
        doneValue = msg.value;
        child.stdin.end();
      } else if (msg.type === "error") {
        childError = msg.plainGit ? new PlainGitError(msg.message) : new Error(msg.message);
        child.stdin.end();
      } else if (msg.type === "rpc") {
        void (async () => {
          try {
            if (!opts.reviewed) throw new Error("no reviewed source available");
            if (msg.method === "reviewed.list") {
              const lists = await opts.reviewed.list(msg.paths);
              writeStdin({ type: "rpcResult", id: msg.id, ok: true, value: lists.map((m) => Object.fromEntries(m)) });
            } else {
              const buf = await opts.reviewed.read(msg.oid);
              writeStdin({ type: "rpcResult", id: msg.id, ok: true, value: buf.toString("base64") });
            }
          } catch (err) {
            writeStdin({ type: "rpcResult", id: msg.id, ok: false, error: String((err as Error)?.message ?? err) });
          }
        })();
      }
    };

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBuf += chunk.toString("utf8");
      for (;;) {
        const nl = stdoutBuf.indexOf("\n");
        if (nl < 0) break;
        const line = stdoutBuf.slice(0, nl).trim();
        stdoutBuf = stdoutBuf.slice(nl + 1);
        if (!line) continue;
        try {
          handleMessage(JSON.parse(line) as ChildMessage);
        } catch {
          stderr = (stderr + "\n" + line).slice(-4096);
        }
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-4096);
    });

    child.stdin.on("error", () => {
      // EPIPE when the fence helper exits immediately (e.g. exit 125); reported in close handler.
    });

    child.once("error", (err) => {
      finish(() => reject(new FencedCleanupError(`fenced clean-up failed to start: ${err.message}`)));
    });

    child.once("close", (code, signal) => {
      finish(() => {
        if (timedOut) return reject(new FencedCleanupError(`fenced clean-up killed after ${Math.round(timeoutMs / 1000)} s`));
        if (childError) return reject(childError);
        if (code === 0 && hasDone) return resolve(doneValue as T);
        const lines = stderr.trim().split("\n").filter(Boolean);
        const detail = (lines.length > 6 ? [...lines.slice(0, 4), ...lines.slice(-2)] : lines).join(" | ").slice(0, 400);
        reject(new FencedCleanupError(`fenced clean-up exited with ${signal ?? `code ${code}`}${detail ? `: ${detail}` : ""}`));
      });
    });

    writeStdin({ op: opts.op });
  });
}
