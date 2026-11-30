// DR-080 (BOS-3108): a hard-coded state list that names "blocked" must decide about "watching", or a merged watch that
// used to sit in Blocked silently drops out of (or into) a sweep. Each such list either names "watching" or carries a
// `// watching: yes|no (why)` comment on its line or the two above. A new list fails here with its file and line.
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src");
const files = (dir: string): string[] => readdirSync(dir).flatMap((f) => (statSync(path.join(dir, f)).isDirectory() ? files(path.join(dir, f)) : f.endsWith(".ts") ? [path.join(dir, f)] : []));
const LIST = /inArray\(tickets\.systemState, \[([^\]]*)\]/g;

describe("state lists decide about watching (DR-080)", () => {
  it("every systemState list naming blocked names watching or says why not", () => {
    const missing: string[] = [];
    let seen = 0;
    for (const f of files(SRC)) {
      const lines = readFileSync(f, "utf8").split("\n");
      lines.forEach((line, i) => {
        for (const m of line.matchAll(LIST)) {
          if (!m[1]!.includes('"blocked"')) continue;
          seen++;
          if (m[1]!.includes('"watching"')) continue;
          if (lines.slice(Math.max(0, i - 2), i + 1).some((l) => /\/\/ watching: (yes|no)\b/.test(l))) continue;
          missing.push(`${path.relative(SRC, f)}:${i + 1}`);
        }
      });
    }
    expect(seen).toBeGreaterThan(5);
    expect(missing, `Add "watching" to the list, or a "// watching: yes|no (why)" line above it (DR-080):\n${missing.join("\n")}`).toEqual([]);
  });
});
