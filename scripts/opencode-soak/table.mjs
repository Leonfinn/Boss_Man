#!/usr/bin/env node
// One line per soak run under a folder (BOS-4037): node table.mjs <runs folder>
// Reads each <label>.csv (and <label>.summary.json when the run wrote one).
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const root = path.resolve(process.argv[2] ?? ".");
const csvs = [];
(function walk(dir, depth) {
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name);
    let st;
    try { st = statSync(p); } catch { continue; }
    if (st.isDirectory()) {
      // A run's own folders (home, data, cwd) hold thousands of files and no results.
      if (depth < 3 && !/\.(home|data|cwd)$/.test(name) && name !== "node_modules") walk(p, depth + 1);
    } else if (name.endsWith(".csv")) csvs.push(p);
  }
})(root, 0);

const version = (bin) => (/2\.5\.0/.test(bin) ? "2.5.0" : /1\.19\.6/.test(bin) ? "1.19.6" : "1.19.3");
console.log(["run", "version", "seconds", "turns", "requests", "largest request MB", "after open MB", "peak MB", "peak at s", "peak all processes MB", "last MB", "ended"].join(" | "));
for (const csv of csvs.sort()) {
  const rows = readFileSync(csv, "utf8").trim().split("\n").slice(1).map((l) => l.split(",").map(Number));
  if (!rows.length) continue;
  let peak = [0, 0, 0, 0];
  let peakAll = 0;
  let last = rows[0];
  for (const r of rows) {
    if (r[3] > peak[3]) peak = r;
    if (r[5] > peakAll) peakAll = r[5];
    if (r[3] > 0) last = r;
  }
  const sumFile = csv.replace(/\.csv$/, ".summary.json");
  const s = existsSync(sumFile) ? JSON.parse(readFileSync(sumFile, "utf8")) : null;
  const ended = s ? (s.stopped ?? (s.error ? `error: ${s.error.slice(0, 60)}` : "finished")) : "no summary (cut short)";
  console.log([
    path.relative(root, csv).replace(/\.csv$/, ""), s ? version(s.bin) : "?", Math.round(rows.at(-1)[0]), s ? `${s.turnsDone}` : rows.at(-1)[1], rows.at(-1)[2],
    s ? (s.maxRequestBytes / 1e6).toFixed(2) : "?", s?.afterOpenMb ?? "?", Math.round(peak[3]), Math.round(peak[0]), Math.round(peakAll), Math.round(last[3]), ended,
  ].join(" | "));
}
