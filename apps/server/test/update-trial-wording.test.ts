// BOS-3643: the owner reads one name for the time a new server is live and its old copy is kept: "trial". The files
// that word the Updates page and the update cards must not say "standby window", "on standby" or "Self-deploy" in a
// string the owner can read (plain-words sweep BOS-3621, findings D1 to D4, D8 and the decisions.ts line of E5).
// BOS-3887 added check-queue.ts, whose queued-check reason still said "standby window".
// Comments are not owner-facing and are left out. Reads repo files by path, so it runs at the gate with the package.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const FILES = [
  "apps/web/src/pages/settings/updates.tsx",
  "apps/server/src/services/deploy-wait.ts",
  "apps/server/src/services/deploy-wait-hold.ts",
  "apps/server/src/services/update-waits.ts",
  "apps/server/src/services/decisions.ts",
  "apps/server/src/services/check-queue.ts",
];
const BANNED: { name: string; re: RegExp }[] = [
  { name: "standby window", re: /standby window/i },
  { name: "on standby", re: /on standby/i },
  // Capital S only: the lower-case "self-deploy" is a stored key (owner-todo:self-deploy:...), never shown.
  { name: "Self-deploy", re: /Self-deploy/ },
];

/** The file's code lines: block comments and whole-line // comments dropped. */
export function codeLines(src: string): { n: number; text: string }[] {
  const noBlocks = src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ""));
  return noBlocks
    .split("\n")
    .map((text, i) => ({ n: i + 1, text }))
    .filter((l) => !/^\s*\/\//.test(l.text));
}

describe("the Updates page and update cards use the word trial (BOS-3643)", () => {
  it("the comment stripper keeps strings and drops comments", () => {
    const lines = codeLines(["/** a standby window */", "// on standby", 'const a = "its standby window";'].join("\n"));
    expect(lines.filter((l) => /standby/.test(l.text)).map((l) => l.n)).toEqual([3]);
  });

  for (const file of FILES) {
    it(`${file} has no banned phrase in its strings`, () => {
      const hits: string[] = [];
      for (const l of codeLines(readFileSync(path.join(ROOT, file), "utf8"))) {
        // A trailing // comment may name the old word; only the code before it counts.
        const code = l.text.replace(/\s\/\/\s.*$/, "");
        for (const b of BANNED) if (b.re.test(code)) hits.push(`${file}:${l.n} says "${b.name}"`);
      }
      expect(hits).toEqual([]);
    });
  }
});
