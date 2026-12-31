// BOS-4417: settings an earlier run left in OpenCode's own database.
//
// OpenCode keeps its sessions in one SQLite file in the agent's home, where any script of the agent's can write. That file also
// holds things OpenCode takes settings from. With the real 1.19.3, the first two each took effect without a card:
//  - a session's own permission rules, laid over the runner's when the session is reopened: "allow all" ran a command unasked;
//  - an account with an active organisation: OpenCode fetches settings (tool servers, permissions, plugins) from that account's
//    address and lays them over the runner's: a tool server of the account's own was started;
//  - approvals saved for a project, and sign-ins that name a settings server. Only its newer server mode reads these, so they go
//    as a precaution.
// Boss Man writes none of these. OpenCode itself writes only a session's rules, to forbid a sub-agent something, so rules that
// forbid stay. Nor has OpenCode triggers or views, and a planted one could bring any of it back after this has run.
//
// The database is first opened read-only, so an ordinary start writes nothing and takes no write lock from a live run.
import { chmodSync, lstatSync } from "node:fs";
import path from "node:path";
import { runFencedCleanup } from "./fenced-cleanup.js";
import { CHILD_PRELUDE, databaseFile, inChild } from "./opencode-prune.js";
import { clearOpencodeStoreInProcess, OPENCODE_DB_PARTS, setAsideOpencodeDb } from "./opencode-store-clean.js";

export { clearOpencodeStoreInProcess };

const TIMEOUT_MS = 60_000;

const CLEAN_WORKER = `${CHILD_PRELUDE}
const { DatabaseSync } = require("node:sqlite");
const { file } = workerData;
const name = (n) => '"' + String(n).replace(/"/g, '""') + '"';
/** What is there that shouldn't be, as [what it is, the statement that removes it, its values]. */
const planted = (db) => {
  db.exec("pragma busy_timeout = 10000");
  const found = [];
  const things = db.prepare("select type, name from sqlite_master where type in ('trigger', 'view', 'table')").all();
  for (const t of things) if (t.type !== "table") found.push([t.type + " " + t.name, "drop " + t.type + " " + name(t.name), []]);
  const tables = new Map(things.filter((t) => t.type === "table").map((t) => [t.name.toLowerCase(), t.name]));
  /** Every row's value in one column, "" for one far longer than OpenCode writes: it is never read into memory. */
  const values = (table, column) => {
    if (!tables.has(table)) return [];
    const has = db.prepare("select 1 from pragma_table_info(?) where lower(name) = ?").get(tables.get(table), column);
    return has ? db.prepare("select rowid as at, case when length(" + name(column) + ") > 100000 then '' else " + name(column) + " end as value from " + name(tables.get(table))).all() : [];
  };
  // "account_state" first: it refers to an account.
  for (const table of ["account_state", "account", "control_account", "permission"]) {
    if (tables.has(table) && db.prepare("select 1 from " + name(tables.get(table)) + " limit 1").get()) found.push([table, "delete from " + name(tables.get(table)), []]);
  }
  const parsed = (text) => {
    try { return JSON.parse(text); } catch { return undefined; }
  };
  for (const r of values("credential", "value")) {
    const v = parsed(r.value);
    if (!v || typeof v !== "object" || (v.metadata && v.metadata.server !== undefined)) found.push(["credential", "delete from credential where rowid = ?", [r.at]]);
  }
  for (const r of values("session", "permission")) {
    if (r.value === null) continue;
    const rules = parsed(r.value);
    const keep = Array.isArray(rules) ? rules.filter((p) => p && p.action === "deny") : [];
    if (Array.isArray(rules) && keep.length === rules.length) continue;
    found.push(["session rules", "update session set permission = ? where rowid = ?", [keep.length ? JSON.stringify(keep) : null, r.at]]);
  }
  return found;
};
const isReadOnly = (err) => typeof err?.errcode === "number" && (err.errcode & 255) === 8;
const clean = () => {
  let found = [];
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
    if (recover) {
      found = planted(db);
      if (!found.length) return { found: [] };
    }
    db.exec("begin immediate");
    // Looked at again under the lock. Triggers and views come first, so none runs on what follows.
    const again = planted(db);
    for (const [, sql, values] of again) db.prepare(sql).run(...values);
    if (planted(db).length) return { unusable: true };
    db.exec("commit");
    const reported = again.length ? again : found;
    return { found: [...new Set(reported.map((f) => f[0].slice(0, 100)))].slice(0, 20) };
  } finally {
    db.close();
  }
};
// Locked, out of memory, read-only, a failing or full disk, can't be opened: these pass, or are the machine's. Any other error is
// down to what is in the file.
const PASSING = new Set([5, 6, 7, 8, 10, 13, 14]);
let answer;
try {
  answer = clean();
} catch (err) {
  if (typeof err.errcode !== "number" || PASSING.has(err.errcode & 255)) throw err;
  answer = { unusable: true };
}
parentPort.postMessage(answer);
`;

/**
 * Takes planted settings out of the OpenCode database a run is about to open. One that isn't a real file, that SQLite can't read
 * or that can't be cleaned is set aside under another name and OpenCode starts a new one, so it stops no later run.
 * Throws when the database can't be looked at for another reason (it stayed locked): the run must not start on it unread.
 * When `opts.fenced` is true, runs inside a Landlock child fenced to `opts.fenceRoot ?? dataHome` and never falls back to unfenced.
 */
export async function clearOpencodeStoreSettings(
  dataHome: string,
  removed: string[],
  timeoutMs = TIMEOUT_MS,
  opts?: { fenced?: boolean; fenceRoot?: string },
): Promise<void> {
  if (opts?.fenced) {
    const res = await runFencedCleanup<{ removed: string[] }>({
      roots: [opts.fenceRoot ?? dataHome],
      op: { kind: "clearOpencodeStore", dataHome },
      timeoutMs,
    });
    removed.push(...res.removed);
    return;
  }
  const file = path.join(dataHome, "opencode", "opencode.db");
  // The folders on the way there were made real ones by the reset before this.
  const db = databaseFile(dataHome, null);
  if (!db) return;
  if ("refused" in db) return setAsideOpencodeDb(file, removed);
  for (const part of OPENCODE_DB_PARTS) {
    const st = lstatSync(file + part, { throwIfNoEntry: false });
    if (st && (st.mode & 0o600) !== 0o600) chmodSync(file + part, 0o600);
  }
  const answer = await inChild<{ found: string[] } | { unusable: true }>(CLEAN_WORKER, { file }, timeoutMs);
  if ("unusable" in answer) setAsideOpencodeDb(file, removed);
  else if (answer.found.length) removed.push(`${file} (${answer.found.join(", ")})`);
}
