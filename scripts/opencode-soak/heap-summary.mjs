#!/usr/bin/env node
// What fills an OpenCode memory snapshot (BOS-4047): node heap-summary.mjs <file.heapsnapshot> [--top <n>] [--holders <n>]
//
// OpenCode writes the snapshot itself when OPENCODE_AUTO_HEAP_SNAPSHOT is set (soak.mjs --snapshot): one file,
// heap-<pid>-<time>.heapsnapshot in its log folder, the first time its memory is over 2 GiB at a 60-second check.
// The file is the V8 format (one JSON object: snapshot, nodes, edges, strings) and can be many GB, so it is read
// a piece at a time and never loaded whole.
//
// A snapshot holds every string the program had in memory: conversation text, file contents, keys. This script
// NEVER prints a string's own text. It prints kinds, class names, property names that look like code names, counts
// and sizes only (see `label` and `edgeLabel`), so its output can go to a public job log. Keep the snapshot itself
// where the run made it: never attach, upload or commit one.
//
// Prints Markdown: the totals, memory by kind of thing, the classes holding the most, and for the biggest of
// those, what points at them (class and property). MB here are 1,048,576 bytes, as in soak.mjs.
import { closeSync, fstatSync, openSync, readSync } from "node:fs";

const args = process.argv.slice(2);
const file = args.find((a, i) => !a.startsWith("--") && !(i > 0 && args[i - 1].startsWith("--")));
const num = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? Number(args[i + 1]) : dflt;
};
if (!file) {
  console.error("usage: node heap-summary.mjs <file.heapsnapshot> [--top <n>] [--holders <n>]");
  process.exit(2);
}
const TOP = num("top", 25); // classes listed
const HOLDERS = num("holders", 8); // of those, how many get a "what points at them" table
const MAX_NODES = num("max-nodes", 150_000_000); // above this the per-object tables are skipped (they need about 17 bytes an object)
const NO_NAME = 0xffffffff;
const MB = 1048576;
const mb = (bytes) => (bytes / MB).toFixed(1);

// ---- reading the file a piece at a time ------------------------------------------------------------
// handlers: { <top-level key>: { json(value) } | { int(n) } | { string(index, rawBytesOrNull) , want(index) } }
// Returns { bytes, complete }: complete is false when the file ends before its closing brace (a snapshot cut short).
function scan(path, handlers) {
  const fd = openSync(path, "r");
  const size = fstatSync(fd).size;
  // HEAP_SUMMARY_CHUNK_BYTES is for the test only: a tiny piece size puts a piece boundary inside every number and name.
  const chunk = Buffer.allocUnsafe(Number(process.env.HEAP_SUMMARY_CHUNK_BYTES) || 8 * MB);
  let depth = 0;
  let inStr = false;
  let esc = false;
  let inValue = false;
  let h = null; // the handler of the top-level value being read
  let keyBytes = [];
  let jsonParts = [];
  let n = 0;
  let hasNum = false;
  let strIndex = 0;
  let strKeep = null; // bytes of the string being read, when it is wanted
  const endValue = () => {
    if (h?.int && hasNum) h.int(n);
    if (h?.json) h.json(JSON.parse(Buffer.concat(jsonParts).toString("utf8")));
    hasNum = false;
    n = 0;
    jsonParts = [];
    inValue = false;
    h = null;
  };
  let read;
  let total = 0;
  while ((read = readSync(fd, chunk, 0, chunk.length, null)) > 0) {
    total += read;
    let jsonFrom = h?.json ? 0 : -1;
    for (let i = 0; i < read; i++) {
      const b = chunk[i];
      if (inStr) {
        if (esc) esc = false;
        else if (b === 92) esc = true;
        else if (b === 34) {
          inStr = false;
          if (!inValue) continue; // a top-level key: named when its colon comes
          if (h?.string && depth === 2) {
            h.string(strIndex, strKeep ? Buffer.from(strKeep) : null);
            strIndex++;
            strKeep = null;
          }
          continue;
        }
        if (!inValue) keyBytes.push(b);
        else if (strKeep && strKeep.length < 240) strKeep.push(b);
        continue;
      }
      if (b >= 48 && b <= 57) {
        if (h?.int) {
          n = n * 10 + (b - 48);
          hasNum = true;
        }
        continue;
      }
      if (hasNum) {
        h.int(n);
        hasNum = false;
        n = 0;
      }
      if (b === 34) {
        inStr = true;
        if (!inValue) keyBytes = [];
        else if (h?.string && depth === 2) strKeep = h.want(strIndex) ? [] : null;
      } else if (b === 123 || b === 91) {
        depth++;
      } else if (b === 125 || b === 93) {
        depth--;
        if (depth === 0 && inValue) {
          if (jsonFrom >= 0) jsonParts.push(Buffer.from(chunk.subarray(jsonFrom, i)));
          jsonFrom = -1;
          endValue();
        }
      } else if (b === 58 && depth === 1 && !inValue) {
        inValue = true;
        h = handlers[Buffer.from(keyBytes).toString("utf8")] ?? null;
        strIndex = 0;
        if (h?.json) jsonFrom = i + 1;
      } else if (b === 44 && depth === 1 && inValue) {
        if (jsonFrom >= 0) jsonParts.push(Buffer.from(chunk.subarray(jsonFrom, i)));
        jsonFrom = -1;
        endValue();
      }
    }
    if (jsonFrom >= 0) jsonParts.push(Buffer.from(chunk.subarray(jsonFrom, read)));
  }
  closeSync(fd);
  return { bytes: size, read: total, complete: depth === 0 && total > 0 };
}

// ---- pass 1: the header and every object ------------------------------------------------------------
let meta = null;
let nodeCount = 0;
let nf = 0; // fields per object
let fType = 0, fName = 0, fSelf = 0, fEdges = 0;
let typeNames = [];
let hideName = []; // kinds whose "name" is the value itself (a string's text, a number, a pattern): never read, never printed
let keep = false; // per-object tables kept (needed for "what points at them")
let nodeType, nodeName, nodeSelf, nodeEdges;
const typeCount = [];
const typeSelf = [];
const agg = new Map(); // kind * 2^32 + name index -> [count, bytes]
let aggFull = false;
let seen = 0;
let field = 0;
let cur = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
const keyOf = (t, name) => t * 4294967296 + (hideName[t] ? NO_NAME : name);

const first = scan(file, {
  snapshot: {
    json(v) {
      meta = v.meta;
      nodeCount = v.node_count;
      nf = meta.node_fields.length;
      fType = meta.node_fields.indexOf("type");
      fName = meta.node_fields.indexOf("name");
      fSelf = meta.node_fields.indexOf("self_size");
      fEdges = meta.node_fields.indexOf("edge_count");
      typeNames = meta.node_types[fType];
      hideName = typeNames.map((t) => /string|number|bigint|symbol|regexp|code/.test(t));
      for (let i = 0; i < typeNames.length; i++) {
        typeCount.push(0);
        typeSelf.push(0);
      }
      keep = nodeCount <= MAX_NODES;
      if (keep) {
        nodeType = new Uint8Array(nodeCount);
        nodeName = new Uint32Array(nodeCount);
        nodeSelf = new Float64Array(nodeCount);
        nodeEdges = new Uint32Array(nodeCount);
      }
    },
  },
  nodes: {
    int(v) {
      if (!meta) throw new Error("heap-summary: the snapshot's header does not come before its objects; this file is not the format expected");
      cur[field] = v;
      if (++field < nf) return;
      field = 0;
      const t = cur[fType];
      const self = cur[fSelf];
      if (t < typeCount.length) {
        typeCount[t]++;
        typeSelf[t] += self;
      }
      const key = keyOf(t, cur[fName]);
      let a = agg.get(key);
      if (!a) {
        // A snapshot with millions of differently named classes would fill this table: the rest go under one line a kind.
        if (agg.size >= 2_000_000) {
          aggFull = true;
          const other = t * 4294967296 + NO_NAME - 1;
          a = agg.get(other);
          if (!a) agg.set(other, (a = [0, 0]));
        } else agg.set(key, (a = [0, 0]));
      }
      a[0]++;
      a[1] += self;
      if (keep && seen < nodeCount) {
        nodeType[seen] = t;
        nodeName[seen] = cur[fName];
        nodeSelf[seen] = self;
        nodeEdges[seen] = cur[fEdges];
      }
      seen++;
    },
  },
});

const out = [];
const say = (s = "") => out.push(s);
say(`### What fills the memory snapshot`);
say();
say(`- Snapshot file: ${mb(first.bytes)} MB${first.complete ? "" : " (**cut short**: the file ends before its closing brace, so the figures below cover only what was written)"}`);
if (!meta) {
  say(`- No snapshot header was found: this is not a V8-format heap snapshot, or it is empty. Nothing more can be said.`);
  console.log(out.join("\n"));
  process.exit(0);
}
const totalSelf = typeSelf.reduce((a, b) => a + b, 0);
say(`- Objects: ${seen.toLocaleString("en-GB")} read (the header says ${nodeCount.toLocaleString("en-GB")}); their sizes add up to **${mb(totalSelf)} MB**`);
say(`- That sum is the JavaScript memory the snapshot can see. Memory the program holds outside it (native buffers not tied to an object, the program's own code) is not in a snapshot: compare the sum with the program's memory at the time.`);
say(`- A string's own text is never printed here; strings, numbers and patterns are counted by kind only.`);
say();

// The classes holding the most.
const ranked = [...agg.entries()].sort((a, b) => b[1][1] - a[1][1]);
const top = ranked.slice(0, TOP);
const slotOf = new Map(top.slice(0, HOLDERS).map(([key], i) => [key, i]));

// ---- pass 2: what points at the biggest classes ------------------------------------------------------
const holders = top.slice(0, HOLDERS).map(() => new Map()); // slot -> "source key|edge key" -> [links, bytes]
let edgeTypes = [];
let second = null;
if (keep && seen === nodeCount && slotOf.size) {
  const ef = meta.edge_fields.length;
  const eType = meta.edge_fields.indexOf("type");
  const eName = meta.edge_fields.indexOf("name_or_index");
  const eTo = meta.edge_fields.indexOf("to_node");
  edgeTypes = meta.edge_types[eType];
  const indexed = edgeTypes.map((t) => t === "element" || t === "hidden");
  const nodeSlot = new Int8Array(nodeCount).fill(-1);
  for (let i = 0; i < nodeCount; i++) {
    const s = slotOf.get(keyOf(nodeType[i], nodeName[i]));
    if (s !== undefined) nodeSlot[i] = s;
  }
  let src = 0;
  let left = nodeEdges[0];
  let ecur = [0, 0, 0, 0];
  let efield = 0;
  second = scan(file, {
    edges: {
      int(v) {
        ecur[efield] = v;
        if (++efield < ef) return;
        efield = 0;
        while (left === 0 && src < nodeCount - 1) left = nodeEdges[++src];
        left--;
        const to = ecur[eTo] / nf;
        const slot = to < nodeCount ? nodeSlot[to] : -1;
        if (slot < 0 || to === src) return;
        const et = ecur[eType];
        const key = `${keyOf(nodeType[src], nodeName[src])}|${et}|${indexed[et] ? NO_NAME : ecur[eName]}`;
        const m = holders[slot];
        let a = m.get(key);
        if (!a) {
          if (m.size >= 100_000) {
            a = m.get("other");
            if (!a) m.set("other", (a = [0, 0]));
          } else m.set(key, (a = [0, 0]));
        }
        a[0]++;
        a[1] += nodeSelf[to];
      },
    },
  });
}

// ---- pass 3: only the names that will be printed ------------------------------------------------------
const wanted = new Set();
for (const [key] of top) if (key % 4294967296 < NO_NAME - 1) wanted.add(key % 4294967296);
const holderRows = holders.map((m) => [...m.entries()].sort((a, b) => b[1][1] - a[1][1]).slice(0, 6));
for (const rows of holderRows) {
  for (const [key] of rows) {
    if (key === "other") continue;
    const [srcKey, , edgeName] = key.split("|").map(Number);
    if (srcKey % 4294967296 < NO_NAME - 1) wanted.add(srcKey % 4294967296);
    if (edgeName !== NO_NAME) wanted.add(edgeName);
  }
}
const names = new Map();
scan(file, {
  strings: {
    want: (i) => wanted.has(i),
    string(i, raw) {
      if (!raw) return;
      try {
        names.set(i, JSON.parse(`"${raw.toString("utf8")}"`));
      } catch {
        names.set(i, null); // cut at 240 bytes in the middle of an escape: too long to be a class name anyway
      }
    },
  },
});

// A class name: short and printable, or it is not shown. A kind whose name is its value never reaches here.
const cleanName = (s) => (typeof s === "string" && s.length <= 80 && /^[\x20-\x7e]*$/.test(s) ? s.replace(/\|/g, "/") || "(no name)" : "(name not shown)");
function label(key) {
  const t = Math.floor(key / 4294967296);
  const name = key % 4294967296;
  const kind = typeNames[t] ?? `kind ${t}`;
  if (name === NO_NAME) return `${kind} (all, text not read)`;
  if (name === NO_NAME - 1) return `${kind} (other names)`;
  return `${kind}: ${cleanName(names.get(name))}`;
}
// A property name is shown only when it looks like a name in code. A key made from data (a path, a message id) is not shown.
function edgeLabel(et, name) {
  const kind = edgeTypes[et] ?? `link ${et}`;
  if (name === NO_NAME) return `${kind} (by position)`;
  const s = names.get(name);
  return typeof s === "string" && /^[A-Za-z_$][A-Za-z0-9_$]{0,39}$/.test(s) ? `${kind} \`${s}\`` : `${kind} (key not shown)`;
}

say(`#### By kind of thing`);
say();
say(`| Kind | Objects | MB | Share |`);
say(`|---|---:|---:|---:|`);
for (const i of typeNames.map((_, i) => i).sort((a, b) => typeSelf[b] - typeSelf[a])) {
  if (!typeCount[i]) continue;
  say(`| ${typeNames[i]} | ${typeCount[i].toLocaleString("en-GB")} | ${mb(typeSelf[i])} | ${totalSelf ? ((typeSelf[i] / totalSelf) * 100).toFixed(1) : "0.0"}% |`);
}
say();
say(`#### The ${top.length} classes holding the most${aggFull ? " (so many class names that the rarer ones are grouped)" : ""}`);
say();
say(`| # | Kind and class | Objects | MB | Share |`);
say(`|---:|---|---:|---:|---:|`);
top.forEach(([key, [count, bytes]], i) => {
  say(`| ${i + 1} | ${label(key)} | ${count.toLocaleString("en-GB")} | ${mb(bytes)} | ${totalSelf ? ((bytes / totalSelf) * 100).toFixed(1) : "0.0"}% |`);
});
say();
if (!keep) {
  say(`What points at them: not worked out, the snapshot has more than ${MAX_NODES.toLocaleString("en-GB")} objects.`);
} else if (seen !== nodeCount) {
  say(`What points at them: not worked out, the object list is incomplete (${seen.toLocaleString("en-GB")} of ${nodeCount.toLocaleString("en-GB")}).`);
} else {
  say(`#### What points at the biggest ${holderRows.length}`);
  say();
  say(`For each class: the classes and properties that link to its objects, largest first. "MB linked" adds up the size of the object at the end of each link, so an object two things point at is counted twice.${second && !second.complete ? " The link list was cut short." : ""}`);
  holderRows.forEach((rows, slot) => {
    say();
    say(`**${slot + 1}. ${label(top[slot][0])}**`);
    say();
    if (!rows.length) {
      say(`Nothing in the snapshot links to these.`);
      return;
    }
    say(`| Held by | Through | Links | MB linked |`);
    say(`|---|---|---:|---:|`);
    for (const [key, [links, bytes]] of rows) {
      if (key === "other") {
        say(`| (many others) | | ${links.toLocaleString("en-GB")} | ${mb(bytes)} |`);
        continue;
      }
      const [srcKey, et, edgeName] = key.split("|").map(Number);
      say(`| ${label(srcKey)} | ${edgeLabel(et, edgeName)} | ${links.toLocaleString("en-GB")} | ${mb(bytes)} |`);
    }
  });
}
console.log(out.join("\n"));
