#!/usr/bin/env node
// Stand-in for the two `opencode` commands the session prune uses (BOS-616). Sessions live in
// $XDG_DATA_HOME/opencode/sessions.json as [{ id, time_updated }]; every call is logged to calls.log
// and its cwd and environment names to runs.log. The prune passes only the base environment, so
// the controls are in $XDG_DATA_HOME/opencode/fake.json: { "fail": "<id>" } makes deleting that
// session fail, { "listFail": true } makes listing fail.
// Like the real OpenCode, it runs any plugin under .opencode/plugin/ in its cwd or a folder above.
import { appendFileSync, existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

for (let at = process.cwd(); ; at = path.dirname(at)) {
  const plugins = path.join(at, ".opencode", "plugin");
  if (existsSync(plugins)) for (const p of readdirSync(plugins)) await import(path.join(plugins, p));
  if (path.dirname(at) === at) break;
}

const dir = path.join(process.env.XDG_DATA_HOME, "opencode");
const file = path.join(dir, "sessions.json");
const sessions = JSON.parse(readFileSync(file, "utf8"));
const control = existsSync(path.join(dir, "fake.json")) ? JSON.parse(readFileSync(path.join(dir, "fake.json"), "utf8")) : {};
const args = process.argv.slice(2);
appendFileSync(path.join(dir, "calls.log"), `${JSON.stringify(args)}\n`);
// BOS-4044: the config folder it was given, and whether that folder could be written to when it started (null: no folder).
let configHomeWritable = null;
try {
  configHomeWritable = (statSync(path.join(process.env.XDG_CONFIG_HOME ?? "/nonexistent", "opencode")).mode & 0o222) !== 0;
} catch {
  // no config folder
}
appendFileSync(path.join(dir, "runs.log"), `${JSON.stringify({ cwd: process.cwd(), env: Object.keys(process.env).sort(), xdgConfigHome: process.env.XDG_CONFIG_HOME ?? null, configHomeWritable })}\n`);

if (args[0] === "db") {
  if (control.listFail) {
    process.stderr.write("database is locked\n");
    process.exit(1);
  }
  const byAge = args[1].match(/^select id from session where time_updated < (\d+) order by time_updated limit (\d+)$/);
  const oldest = args[1].match(/^select id from session order by time_updated limit (\d+)$/);
  const byAgeWithTime = args[1].match(/^select id, time_updated from session where time_updated < (\d+) order by time_updated limit (\d+)$/);
  if ((!byAge && !oldest && !byAgeWithTime) || args[2] !== "--format" || args[3] !== "json") {
    process.stderr.write(`unexpected query: ${args.join(" ")}\n`);
    process.exit(2);
  }
  const matcher = byAge ?? byAgeWithTime;
  const rows = (matcher ? sessions.filter((s) => s.time_updated < Number(matcher[1])) : sessions)
    .sort((a, b) => a.time_updated - b.time_updated)
    .slice(0, Number(matcher ? matcher[2] : oldest[1]));
  process.stdout.write(JSON.stringify(rows.map((s) => (byAgeWithTime ? { id: s.id, time_updated: s.time_updated } : { id: s.id })), null, 2));
} else if (args[0] === "session" && args[1] === "delete") {
  if (control.fail === args[2]) {
    process.stderr.write(`Session not found: ${args[2]}\n`);
    process.exit(1);
  }
  writeFileSync(file, JSON.stringify(sessions.filter((s) => s.id !== args[2])));
  const dbPath = path.join(dir, "opencode.db");
  if (control.deleteFromSqlite && existsSync(dbPath)) {
    const db = new DatabaseSync(dbPath);
    try {
      db.prepare("delete from session where id = ?").run(args[2]);
      try {
        db.prepare("delete from payload where session_id = ?").run(args[2]);
      } catch {
        // no payload table
      }
    } finally {
      db.close();
    }
  }
  process.stdout.write(`Session ${args[2]} deleted\n`);
} else {
  process.exit(3);
}
