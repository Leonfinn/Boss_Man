// BOS-4417 (security round 3): child entry point spawned inside the Landlock fence by `fenced-cleanup.ts`.
// Communicates with the runner parent over stdin/stdout as newline-delimited JSON so `console.log` is redirected to stderr.
import { existsSync, lstatSync, rmSync, symlinkSync } from "node:fs";
import path from "node:path";
import type { CleanupOp, MendCopyResult, PrepareHomeResult, ResetCwdResult } from "./fenced-cleanup.js";
import { GitConfigGuard, PlainGitError } from "./git-config-guard.js";
import { prepareOpencodeConfigHome } from "./opencode-config-home.js";
import { clearOpencodeStoreInProcess } from "./opencode-store-clean.js";
import {
  clearNonFolders,
  clearUnsafeGitConfig,
  openCopy,
  openFolder,
  realDirsUnder,
  removeEntrySafe,
  resetCwdInProcess,
  resetHomeInProcess,
  type ReviewedEntry,
  type ReviewedFiles,
} from "./protected-files.js";
import { onDisk, writeSetAside } from "./set-aside.js";

// Keep stdout exclusively for NDJSON protocol frames.
console.log = (...args: unknown[]) => console.error(...args);

const send = (msg: unknown) => {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
};

type RpcResult = { type: "rpcResult"; id: number; ok: boolean; value?: unknown; error?: string };

const pendingRpc = new Map<number, { resolve: (v: unknown) => void; reject: (err: Error) => void }>();
let nextRpcId = 1;

function callRpc(method: "reviewed.list", payload: { paths: string[] }): Promise<Array<Record<string, ReviewedEntry>>>;
function callRpc(method: "reviewed.read", payload: { oid: string }): Promise<string>;
function callRpc(method: "reviewed.list" | "reviewed.read", payload: Record<string, unknown>): Promise<unknown> {
  const id = nextRpcId++;
  return new Promise((resolve, reject) => {
    pendingRpc.set(id, { resolve, reject });
    send({ type: "rpc", id, method, ...payload });
  });
}

function makeRpcReviewed(): ReviewedFiles {
  return {
    list: async (paths) => (await callRpc("reviewed.list", { paths })).map((o) => new Map(Object.entries(o))),
    read: async (oid) => Buffer.from(await callRpc("reviewed.read", { oid }), "base64"),
  };
}

async function runOp(op: CleanupOp): Promise<unknown> {
  const log = (message: string) => send({ type: "log", message });

  switch (op.kind) {
    case "prepareAndResetHome": {
      const dirsCleared: string[] = [];
      let opencodeConfig: { removed: string[]; closed: boolean } | undefined;
      const removed: string[] = [];
      const opencodeStoreCleared: string[] = [];

      openFolder(op.home);
      if (op.dirs) {
        for (const d of op.dirs) {
          clearNonFolders(op.home, d, dirsCleared);
          if (!realDirsUnder(op.home, path.relative(op.home, d))) {
            throw new Error(`${path.relative(op.home, d)} in the agent's home isn't a folder.`);
          }
        }
      }
      if (op.closeOpencodeConfig) {
        let r: ReturnType<typeof prepareOpencodeConfigHome>;
        try {
          r = prepareOpencodeConfigHome(op.closeOpencodeConfig);
        } catch (err) {
          throw new Error(`OpenCode's config folder couldn't be closed against its first-start install: ${String((err as Error)?.message ?? err)}`);
        }
        opencodeConfig = { removed: r.removed, closed: r.closed };
      }
      if (op.memoryLink) {
        const { target, link } = op.memoryLink;
        clearNonFolders(op.home, path.dirname(link), []);
        if (realDirsUnder(op.home, path.relative(op.home, path.dirname(link))) && !lstatSync(link, { throwIfNoEntry: false })) {
          try {
            symlinkSync(target, link);
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "EEXIST" || !lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) throw err;
          }
        }
      }
      if (op.reset) {
        resetHomeInProcess({ home: op.home, ...op.reset }, removed);
      }
      if (op.opencodeStore) {
        clearOpencodeStoreInProcess(op.opencodeStore.dataHome, opencodeStoreCleared);
      }
      return { dirsCleared, opencodeConfig, removed, opencodeStoreCleared } satisfies PrepareHomeResult;
    }

    case "resetCwd": {
      const removed: string[] = [];
      const reviewed = op.hasReviewed ? makeRpcReviewed() : undefined;
      const config = await resetCwdInProcess({ cwd: op.cwd, pathEnv: op.pathEnv, reviewed, log }, removed);
      return { removed, config: config?.serialize() ?? null } satisfies ResetCwdResult;
    }

    case "clearOpencodeStore": {
      const removed: string[] = [];
      clearOpencodeStoreInProcess(op.dataHome, removed);
      return { removed };
    }

    case "writeSetAside": {
      writeSetAside(op.dir, new Map(Object.entries(op.list)));
      return { ok: true };
    }

    case "removeNonDirs": {
      for (const rel of op.rels) {
        if ((onDisk(op.dir, rel, "")?.mode ?? "040000") !== "040000") {
          removeEntrySafe(path.join(op.dir, rel), []);
        }
      }
      return { ok: true };
    }

    case "mendCopy": {
      openFolder(op.dir);
      const gitDir = path.join(op.dir, ".git");
      if (!lstatSync(gitDir, { throwIfNoEntry: false })?.isDirectory()) {
        return { needsNewConfig: false, indexRemoved: false, indexIsFile: false } satisfies MendCopyResult;
      }
      openCopy(op.dir);
      const config = path.join(gitDir, "config");
      let needsNewConfig = false;
      if (clearUnsafeGitConfig(gitDir, [])) {
        const guard = new GitConfigGuard({ PATH: op.pathEnv ?? process.env.PATH }, log);
        const err = await guard.check(config).then(
          () => null,
          (e: unknown) => e ?? new Error("unknown"),
        );
        if (err && !existsSync(`${config}.lock`)) {
          rmSync(config, { force: true });
          needsNewConfig = true;
        }
      } else {
        needsNewConfig = true;
      }
      const index = path.join(gitDir, "index");
      const st = lstatSync(index, { throwIfNoEntry: false });
      let indexRemoved = false;
      let indexIsFile = false;
      if (st) {
        if (st.isFile()) {
          indexIsFile = true;
        } else {
          rmSync(index, { recursive: true, force: true });
          indexRemoved = true;
        }
      }
      return { needsNewConfig, indexRemoved, indexIsFile } satisfies MendCopyResult;
    }

    case "removeIndex": {
      rmSync(path.join(op.dir, ".git", "index"), { recursive: true, force: true });
      return { ok: true };
    }

    case "openCopy": {
      openCopy(op.dir);
      return { ok: true };
    }

    case "removeFile": {
      rmSync(op.path, { force: true });
      return { ok: true };
    }
  }
}

let started = false;
let stdinBuf = "";

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  stdinBuf += chunk;
  for (;;) {
    const nl = stdinBuf.indexOf("\n");
    if (nl < 0) break;
    const line = stdinBuf.slice(0, nl).trim();
    stdinBuf = stdinBuf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line) as { op?: CleanupOp } | RpcResult;
    if ("type" in msg && msg.type === "rpcResult") {
      const p = pendingRpc.get(msg.id);
      if (!p) continue;
      pendingRpc.delete(msg.id);
      if (msg.ok) p.resolve(msg.value);
      else p.reject(new Error(msg.error ?? "RPC failed"));
    } else if (!started && "op" in msg && msg.op) {
      started = true;
      void runOp(msg.op).then(
        (value) => send({ type: "done", value }),
        (err: unknown) => {
          send({
            type: "error",
            message: String((err as Error)?.message ?? err),
            plainGit: err instanceof PlainGitError,
          });
          process.exitCode = 1;
        },
      );
    }
  }
});

process.stdin.on("end", () => {
  for (const [, p] of pendingRpc) p.reject(new Error("parent closed stdin"));
  pendingRpc.clear();
});
