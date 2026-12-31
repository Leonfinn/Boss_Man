// BOS-4417: in-process OpenCode SQLite cleaner shared by `fenced-cleanup-main.ts` (running inside the Landlock fence)
// and `opencode-store.ts`. Kept free of `opencode-prune.ts` / `session-manager.ts` imports so the fenced clean-up child
// loads only leaf modules with no circular ESM imports.
import { chmodSync, lstatSync, renameSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { removeEntrySafe } from "./protected-files.js";

/** SQLite's own files beside a database. */
export const OPENCODE_DB_PARTS = ["", "-wal", "-shm", "-journal"] as const;

// Locked, out of memory, read-only, a failing or full disk, can't be opened: these pass, or are the machine's. Any other error is
// down to what is in the file.
const PASSING = new Set([5, 6, 7, 8, 10, 13, 14]);

function checkOpencodeDbFiles(dataHome: string): { file: string } | { refused: string } | null {
  const file = path.join(dataHome, "opencode", "opencode.db");
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (!st) return null;
  if (!st.isFile()) return { refused: `${file} isn't a regular file` };
  for (const extra of ["-wal", "-shm", "-journal"]) {
    const s = lstatSync(file + extra, { throwIfNoEntry: false });
    if (s && !s.isFile()) return { refused: `${file}${extra} isn't a regular file` };
  }
  return { file };
}

function cleanOpencodeDbDirect(file: string): { found: string[] } | { unusable: true } {
  const quote = (n: string) => `"${String(n).replace(/"/g, '""')}"`;
  const planted = (db: DatabaseSync): Array<[string, string, Array<string | number | null>]> => {
    db.exec("pragma busy_timeout = 10000");
    db.exec("pragma temp_store = memory");
    const found: Array<[string, string, Array<string | number | null>]> = [];
    const things = db.prepare("select type, name from sqlite_master where type in ('trigger', 'view', 'table')").all() as Array<{ type: string; name: string }>;
    for (const t of things) if (t.type !== "table") found.push([`${t.type} ${t.name}`, `drop ${t.type} ${quote(t.name)}`, []]);
    const tables = new Map(things.filter((t) => t.type === "table").map((t) => [t.name.toLowerCase(), t.name]));
    const values = (table: string, column: string): Array<{ at: number; value: string | null }> => {
      const realTable = tables.get(table);
      if (!realTable) return [];
      const has = db.prepare("select 1 from pragma_table_info(?) where lower(name) = ?").get(realTable, column);
      return has
        ? (db
            .prepare(`select rowid as at, case when length(${quote(column)}) > 100000 then '' else ${quote(column)} end as value from ${quote(realTable)}`)
            .all() as Array<{ at: number; value: string | null }>)
        : [];
    };
    for (const table of ["account_state", "account", "control_account", "permission"]) {
      const realTable = tables.get(table);
      if (realTable && db.prepare(`select 1 from ${quote(realTable)} limit 1`).get()) found.push([table, `delete from ${quote(realTable)}`, []]);
    }
    const parsed = (text: string | null): unknown => {
      if (typeof text !== "string") return undefined;
      try {
        return JSON.parse(text);
      } catch {
        return undefined;
      }
    };
    for (const r of values("credential", "value")) {
      const v = parsed(r.value) as { metadata?: { server?: unknown } } | null | undefined;
      if (!v || typeof v !== "object" || (v.metadata && v.metadata.server !== undefined)) found.push(["credential", "delete from credential where rowid = ?", [r.at]]);
    }
    for (const r of values("session", "permission")) {
      if (r.value === null) continue;
      const rules = parsed(r.value);
      const keep = Array.isArray(rules) ? rules.filter((p) => p && (p as { action?: unknown }).action === "deny") : [];
      if (Array.isArray(rules) && keep.length === rules.length) continue;
      found.push(["session rules", "update session set permission = ? where rowid = ?", [keep.length ? JSON.stringify(keep) : null, r.at]]);
    }
    return found;
  };
  const isReadOnly = (err: unknown): boolean => {
    const code = (err as { errcode?: unknown })?.errcode;
    return typeof code === "number" && (code & 255) === 8;
  };
  try {
    let found: Array<[string, string, Array<string | number | null>]> = [];
    let recover = false;
    try {
      const look = new DatabaseSync(file, { readOnly: true });
      try {
        found = planted(look);
      } finally {
        look.close();
      }
    } catch (err) {
      // BOS-4944: a hot journal (or WAL needing recovery) left by a crash cannot be rolled back on a read-only handle
      // (SQLITE_READONLY, code 8 family). Retry read-write so SQLite rolls it back, then run the same look and clean.
      if (!isReadOnly(err)) throw err;
      recover = true;
    }
    if (!recover && !found.length) return { found: [] };
    const db = new DatabaseSync(file);
    try {
      db.exec("pragma busy_timeout = 10000");
      db.exec("pragma temp_store = memory");
      if (recover) {
        found = planted(db);
        if (!found.length) return { found: [] };
      }
      db.exec("begin immediate");
      const again = planted(db);
      for (const [, sql, vals] of again) db.prepare(sql).run(...vals);
      if (planted(db).length) return { unusable: true };
      db.exec("commit");
      const reported = again.length ? again : found;
      return { found: [...new Set(reported.map((f) => f[0].slice(0, 100)))].slice(0, 20) };
    } finally {
      db.close();
    }
  } catch (err) {
    const code = (err as { errcode?: unknown })?.errcode;
    if (typeof code !== "number" || PASSING.has(code & 255)) throw err;
    return { unusable: true };
  }
}

/** One earlier copy is kept, so a script that breaks the database every run can't fill the disk with them. */
export function setAsideOpencodeDb(file: string, removed: string[]): void {
  for (const part of OPENCODE_DB_PARTS) {
    const kept = `${file}.unreadable${part}`;
    removeEntrySafe(kept, []);
    if (lstatSync(file + part, { throwIfNoEntry: false })) renameSync(file + part, kept);
  }
  removed.push(`${file} (unreadable, kept as ${path.basename(file)}.unreadable)`);
}

/**
 * Cleans OpenCode's database in the current process.
 * On fenced runs this runs inside the Landlock-fenced clean-up child (`fenced-cleanup-main.ts`, `rw: [home]`).
 */
export function clearOpencodeStoreInProcess(dataHome: string, removed: string[]): void {
  const file = path.join(dataHome, "opencode", "opencode.db");
  const db = checkOpencodeDbFiles(dataHome);
  if (!db) return;
  if ("refused" in db) return setAsideOpencodeDb(file, removed);
  for (const part of OPENCODE_DB_PARTS) {
    const st = lstatSync(file + part, { throwIfNoEntry: false });
    if (st && (st.mode & 0o600) !== 0o600) chmodSync(file + part, 0o600);
  }
  const answer = cleanOpencodeDbDirect(file);
  if ("unusable" in answer) setAsideOpencodeDb(file, removed);
  else if (answer.found.length) removed.push(`${file} (${answer.found.join(", ")})`);
}
