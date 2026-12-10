import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { build } from "../scripts/build.mjs";
import { accessibilityProblems, checkSite } from "../scripts/check.mjs";
import { renderMarkdown } from "../scripts/markdown.mjs";

const render = (md: string) => renderMarkdown(md, { name: "t.md", repo: "https://github.com/o/r" }).html;

describe("guide markup is usable without a mouse (BOS-3782)", () => {
  it("makes every sideways-scrolling code block a named, focusable region", () => {
    const html = render("## Install it\n\n```sh Run this\necho hi\n```\n");
    expect(html).toContain('<pre tabindex="0" role="region" aria-label="Run this — code">');
    expect(html).toContain('aria-label="Copy: Run this — code"');
    expect(accessibilityProblems(html)).toEqual([]);
  });

  it("names a code block with no label from its heading, and numbers the second one there", () => {
    const html = render("## Step one\n\n```sh\na\n```\n\n```sh\nb\n```\n");
    expect(html).toContain('aria-label="Step one — code"');
    expect(html).toContain('aria-label="Step one — code (2)"');
  });

  it("keeps markup out of the name: the label shows it, the aria-label reads as plain text", () => {
    const html = render("## Heading\n\n```sh Run **it** now\necho hi\n```\n");
    expect(html).toContain('<p class="g-code-label">Run <strong>it</strong> now</p>');
    expect(html).toContain('aria-label="Run it now — code"');
    expect(html).toContain('aria-label="Copy: Run it now — code"');
  });

  it("gives each table its own name and an empty header cell hidden text", () => {
    const html = render("## Side by side\n\n| | A |\n|---|---|\n| x | 1 |\n\n| | B |\n|---|---|\n| y | 2 |\n\n## Which suits\n\n| One | Two |\n|---|---|\n| 1 | 2 |\n");
    expect(html).toContain('<caption class="sr-only">Side by side — table</caption>');
    expect(html).toContain('<caption class="sr-only">Side by side — table (2)</caption>');
    expect(html).toContain('<caption class="sr-only">Which suits — table</caption>');
    expect(html).toContain('<th scope="col"><span class="sr-only">Column 1</span></th>');
    expect(accessibilityProblems(html)).toEqual([]);
  });

  it("gives a note its own name from its heading, or from the section when it has none", () => {
    const html = render("## Before you start\n\n:::note You need\n- a key\n:::\n\n:::note\n- a folder\n:::\n");
    expect(html).toContain('<aside class="note" aria-label="You need — note">');
    expect(html).toContain('<aside class="note" aria-label="Before you start — note">');
    expect(accessibilityProblems(html)).toEqual([]);
  });

  it("rejects the old markup when it comes back: an unnamed code block, two landmarks with one name, an empty header and a bare Copy button", () => {
    expect(accessibilityProblems("<pre><code>x</code></pre>")).toContain("a code block is not focusable (its <pre> has no tabindex)");
    expect(accessibilityProblems('<pre tabindex="0"><code>x</code></pre>')).toContain("a code block has no name (its <pre> has no aria-label)");
    expect(accessibilityProblems('<div role="region" aria-label="Same"></div><div role="region" aria-label="Same"></div>')).toContain('two region landmarks share the name "Same"');
    expect(accessibilityProblems('<aside aria-label="Same"></aside><aside aria-label="Same"></aside>')).toContain('two aside landmarks share the name "Same"');
    expect(accessibilityProblems("<table><thead><tr><th></th></tr></thead></table>")).toContain("a table header cell is empty");
    expect(accessibilityProblems('<button type="button" data-copy>Copy</button>')).toContain("a Copy button has no aria-label");
  });
});

describe("site check refuses the accessibility faults (BOS-3782)", () => {
  let tmp: string;
  let dist: string;
  beforeAll(() => {
    tmp = mkdtempSync(path.join(tmpdir(), "site-a11y-"));
    dist = path.join(tmp, "dist");
    build({ outDir: dist, siteUrl: "", portalUrl: "" });
  });
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));

  const edit = (file: string, fn: (html: string) => string) => {
    const f = path.join(dist, file);
    const original = readFileSync(f, "utf8");
    writeFileSync(f, fn(original));
    return () => writeFileSync(f, original);
  };

  it("passes on the real build (every guide page)", () => {
    expect(checkSite(dist)).toEqual([]);
    const pages = (readdirSync(dist, { recursive: true }) as string[]).map(String).filter((f) => f.startsWith("guides/") && f.endsWith(".html"));
    expect(pages.length).toBeGreaterThan(10);
  });

  it("catches a code block that lost its focus or its name", () => {
    const undo = edit("guides/install-on-linux.html", (h) => h.replace('<pre tabindex="0" role="region"', "<pre role=\"region\""));
    const problems: string[] = checkSite(dist);
    undo();
    expect(problems.some((p) => p.includes("a code block is not focusable"))).toBe(true);
  });

  it("catches a stripped Copy button name and two landmarks that share a name", () => {
    const undo = edit("guides/install-on-linux.html", (h) => h.replace(/ aria-label="Copy: [^"]*"/, ""));
    const undo2 = edit("boss-man-vs-paperclip.html", (h) => h.replace("</main>", '<div role="region" aria-label="Same"></div><div role="region" aria-label="Same"></div></main>'));
    const problems: string[] = checkSite(dist);
    undo();
    undo2();
    expect(problems).toContain("guides/install-on-linux.html: a Copy button has no aria-label");
    expect(problems).toContain('boss-man-vs-paperclip.html: two region landmarks share the name "Same"');
  });

  it("catches an empty header cell", () => {
    const undo = edit("boss-man-vs-paperclip.html", (h) => h.replace('<th scope="col"><span class="sr-only">Column 1</span></th>', "<th></th>"));
    const problems: string[] = checkSite(dist);
    undo();
    expect(problems).toContain("boss-man-vs-paperclip.html: a table header cell is empty");
  });
});
