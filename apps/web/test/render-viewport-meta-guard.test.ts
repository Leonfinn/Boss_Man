// BOS-4895: browser render tests under apps/web/test build their page HTML and hand it to Playwright's
// page.setContent. Without <meta name="viewport" content="width=device-width, initial-scale=1">, a phone
// case (isMobile: true) lays out at 980 CSS px and never exercises the narrow media queries. This guard
// fails if any such test's page omits the meta, or has only a partial one (no initial-scale=1).
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const OWN_FILE = path.basename(fileURLToPath(import.meta.url));
export const VIEWPORT_META = '<meta name="viewport" content="width=device-width, initial-scale=1">';

export type ViewportFinding = { file: string; reason: string };

/** A head may pull the meta from a shared constant (for example `const head = \`...${VIEWPORT_META}...\``). */
function headCarriesMeta(source: string, head: string): boolean {
  if (head.includes(VIEWPORT_META)) return true;
  for (const m of head.matchAll(/\$\{\s*([A-Za-z_$][\w$]*)\s*\}/g)) {
    const name = m[1]!;
    const decl = source.match(new RegExp(`(?:const|let|var)\\s+${name}\\s*=\\s*[\\s\\S]*?;`));
    if (decl && decl[0].includes(VIEWPORT_META)) return true;
  }
  return false;
}

/** Findings for one test file: each page HTML built with setContent must carry the full viewport meta in its head. */
export function viewportMetaFindings(file: string, source: string): ViewportFinding[] {
  if (!/\bsetContent\s*\(/.test(source)) return [];
  if (!/<!doctype html|<html[\s>]/i.test(source)) return [];
  const heads = [...source.matchAll(/<head(?:\s[^>]*)?>/gi)];
  if (heads.length === 0) {
    return [{ file, reason: `builds a page with setContent but has no <head> carrying ${VIEWPORT_META}` }];
  }
  const findings: ViewportFinding[] = [];
  for (const m of heads) {
    const start = m.index ?? 0;
    const close = source.indexOf("</head>", start + m[0].length);
    const head = close === -1 ? source.slice(start, start + 1000) : source.slice(start, close);
    if (!headCarriesMeta(source, head)) {
      findings.push({ file, reason: `page <head> (offset ${start}) omits ${VIEWPORT_META}` });
    }
  }
  return findings;
}

const testFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return testFiles(p);
    return /\.test\.tsx?$/.test(e.name) ? [p] : [];
  });

describe("browser render tests set the viewport meta (BOS-4895)", () => {
  it("every page built with page.setContent includes width=device-width, initial-scale=1", () => {
    const findings: ViewportFinding[] = [];
    for (const abs of testFiles(TEST_DIR)) {
      if (path.basename(abs) === OWN_FILE) continue;
      const rel = path.relative(TEST_DIR, abs).split(path.sep).join("/");
      findings.push(...viewportMetaFindings(rel, readFileSync(abs, "utf8")));
    }
    expect(
      findings,
      `Add ${VIEWPORT_META} inside <head> of each page HTML below:\n${findings.map((f) => `  ${f.file} — ${f.reason}`).join("\n")}`,
    ).toEqual([]);
  });

  it("catches a page without the meta and one with only a partial meta", () => {
    const page = (meta: string) => `await page.setContent(\`<!doctype html><html><head><meta charset="utf-8">${meta}<style></style></head><body></body></html>\`);`;
    expect(viewportMetaFindings("missing.test.ts", page(""))).toHaveLength(1);
    expect(viewportMetaFindings("partial.test.ts", page('<meta name="viewport" content="width=device-width">'))).toHaveLength(1);
    expect(viewportMetaFindings("ok.test.ts", page(VIEWPORT_META))).toEqual([]);
    expect(viewportMetaFindings("fragment.test.ts", `await page.setContent("<p>not a page</p>");`)).toEqual([]);
  });

  it("accepts a shared head constant that carries the meta, and still catches one that does not", () => {
    const shared = (meta: string) => `const head = \`<meta charset="utf-8">${meta}<style></style>\`;
const html = \`<!doctype html><html><head>\${head}</head><body></body></html>\`;
await page.setContent(html);`;
    expect(viewportMetaFindings("shared-ok.test.ts", shared(VIEWPORT_META))).toEqual([]);
    expect(viewportMetaFindings("shared-missing.test.ts", shared(""))).toHaveLength(1);
  });

  it("checks each page HTML in a file, not just the first", () => {
    const src = `const a = \`<!doctype html><html><head>${VIEWPORT_META}</head><body></body></html>\`;
const b = \`<!doctype html><html><head><style></style></head><body></body></html>\`;
await page.setContent(a); await page.setContent(b);`;
    expect(viewportMetaFindings("two.test.ts", src)).toHaveLength(1);
  });
});
