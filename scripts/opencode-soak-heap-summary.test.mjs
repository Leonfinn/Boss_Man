// scripts/opencode-soak/heap-summary.mjs (BOS-4047): the summary of an OpenCode memory snapshot that a public job log
// may carry. Run: node --test scripts/opencode-soak-heap-summary.test.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "opencode-soak", "heap-summary.mjs");
const dir = mkdtempSync(path.join(tmpdir(), "heap-summary-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const MB = 1048576;
// A hand-made snapshot in the format OpenCode's writer uses (read from a real one made by the Bun inside OpenCode 1.19.3):
// a root, one Holder, one Array, three Packuments and the three 5 MB strings they hold. A string's "name" is its text.
function snapshot() {
  const strings = ["(GC roots)", "Holder", "Array", "Packument", "MADE-UP-PRIVATE-TEXT-1", "MADE-UP-PRIVATE-TEXT-2", "MADE-UP-PRIVATE-TEXT-3", "packuments", "text", "/made-up/data/key.txt"];
  const S = (s) => strings.indexOf(s);
  const types = ["hidden", "array", "string", "object", "code", "closure", "regexp", "number", "native", "synthetic", "concatenated string", "sliced string", "symbol", "bigint", "object shape"];
  const T = (t) => types.indexOf(t);
  // type, name, id, self_size, edge_count, trace_node_id, detachedness
  const nodes = [
    [T("synthetic"), S("(GC roots)"), 1, 0, 1],
    [T("object"), S("Holder"), 2, 64, 2],
    [T("object"), S("Array"), 3, 32, 3],
    [T("object"), S("Packument"), 4, MB, 1],
    [T("object"), S("Packument"), 5, MB, 1],
    [T("object"), S("Packument"), 6, MB, 1],
    [T("string"), S("MADE-UP-PRIVATE-TEXT-1"), 7, 5 * MB, 0],
    [T("string"), S("MADE-UP-PRIVATE-TEXT-2"), 8, 5 * MB, 0],
    [T("string"), S("MADE-UP-PRIVATE-TEXT-3"), 9, 5 * MB, 0],
  ];
  const E = { element: 1, property: 2, internal: 3 };
  const to = (i) => i * 7;
  // type, name_or_index, to_node; listed in the order of the objects that own them
  const edges = [
    [E.internal, S("(GC roots)"), to(1)],
    [E.property, S("packuments"), to(2)],
    [E.property, S("/made-up/data/key.txt"), to(3)],
    [E.element, 0, to(3)],
    [E.element, 1, to(4)],
    [E.element, 2, to(5)],
    [E.property, S("text"), to(6)],
    [E.property, S("text"), to(7)],
    [E.property, S("text"), to(8)],
  ];
  return {
    snapshot: {
      meta: {
        node_fields: ["type", "name", "id", "self_size", "edge_count", "trace_node_id", "detachedness"],
        node_types: [types, "string", "number", "number", "number", "number", "number"],
        edge_fields: ["type", "name_or_index", "to_node"],
        edge_types: [["context", "element", "property", "internal", "hidden", "shortcut", "weak"], "string_or_number", "node"],
      },
      node_count: nodes.length,
      edge_count: edges.length,
      trace_function_count: 0,
    },
    nodes: nodes.flatMap((n) => [...n, 0, 0]),
    edges: edges.flat(),
    trace_function_infos: [],
    trace_tree: [],
    samples: [],
    locations: [],
    strings,
  };
}
const write = (name, text) => {
  const p = path.join(dir, name);
  writeFileSync(p, text);
  return p;
};
const run = (file, env = {}) => execFileSync(process.execPath, [script, file], { encoding: "utf8", env: { ...process.env, ...env } });
const whole = write("whole.heapsnapshot", JSON.stringify(snapshot()));

test("names what holds the memory: kinds, classes, and what points at them", () => {
  const out = run(whole);
  assert.match(out, /Objects: 9 read \(the header says 9\); their sizes add up to \*\*18\.0 MB\*\*/);
  assert.match(out, /\| string \| 3 \| 15\.0 \| 83\.3% \|/);
  assert.match(out, /\| 1 \| string \(all, text not read\) \| 3 \| 15\.0 \| 83\.3% \|/);
  assert.match(out, /\| 2 \| object: Packument \| 3 \| 3\.0 \| 16\.7% \|/);
  // The strings are held by Packument.text; the Packuments by the Array's places and by one Holder property.
  assert.match(out, /\| object: Packument \| property `text` \| 3 \| 15\.0 \|/);
  assert.match(out, /\| object: Array \| element \(by position\) \| 3 \| 3\.0 \|/);
  assert.match(out, /\| object: Holder \| property \(key not shown\) \| 1 \| 1\.0 \|/);
});

test("never prints a string's text, or a property key made from data", () => {
  const out = run(whole);
  assert.doesNotMatch(out, /MADE-UP-PRIVATE-TEXT/);
  assert.doesNotMatch(out, /made-up\/data/);
});

test("reads the same from pieces of 7 bytes as from the whole file (a piece boundary inside every number and name)", () => {
  assert.equal(run(whole, { HEAP_SUMMARY_CHUNK_BYTES: "7" }), run(whole));
  // The real writers differ in spacing: Node puts each object on its own line, Bun writes one line.
  const spaced = write("spaced.heapsnapshot", JSON.stringify(snapshot(), null, 1));
  assert.equal(run(spaced, { HEAP_SUMMARY_CHUNK_BYTES: "5" }).replace(/Snapshot file: [\d.]+ MB/, ""), run(whole).replace(/Snapshot file: [\d.]+ MB/, ""));
});

test("a snapshot cut short is reported as cut short, not as a full one", () => {
  const text = JSON.stringify(snapshot());
  const cut = write("cut.heapsnapshot", text.slice(0, text.indexOf('"edges"') + 20));
  const out = run(cut);
  assert.match(out, /\*\*cut short\*\*/);
  assert.match(out, /Objects: 9 read/);
  assert.doesNotMatch(out, /MADE-UP-PRIVATE-TEXT/);
  const inNodes = write("cut-nodes.heapsnapshot", text.slice(0, text.indexOf('"nodes"') + 40));
  assert.match(run(inNodes), /What points at them: not worked out, the object list is incomplete/);
});

test("a file that is not a snapshot says so and exits 0", () => {
  assert.match(run(write("empty.heapsnapshot", "{}")), /No snapshot header was found/);
  assert.match(run(write("none.heapsnapshot", "")), /No snapshot header was found/);
});
