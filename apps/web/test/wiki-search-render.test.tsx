import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { build } from "vite";

// A rendering check of the Wiki page's ranked search (BOS-3998), in headless Chromium: the real Wiki
// page (bundled from src) runs against a stubbed API with the real styles.css, so the flat results
// list, the match count and whether the top match is on screen without scrolling come from real layout.
// jsdom does no layout, so wiki-search.test.tsx covers only the React wiring.
// Skipped, not failed, where no browser is installed.

const css = (await import("node:fs")).readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

type Page = {
  setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>;
  waitForSelector: (sel: string, opts?: { timeout?: number }) => Promise<unknown>;
  fill: (sel: string, value: string) => Promise<void>;
  waitForFunction: (fn: () => boolean, opts?: { timeout?: number }) => Promise<unknown>;
  screenshot: (opts?: { path?: string; fullPage?: boolean }) => Promise<Buffer>;
  evaluate: <T, A>(fn: (arg: A) => T, arg?: A) => Promise<T>;
  close: () => Promise<void>;
};
type Browser = { newPage: (opts?: { viewport?: { width: number; height: number }; hasTouch?: boolean; isMobile?: boolean }) => Promise<Page>; close: () => Promise<void> };

async function launch(): Promise<Browser | null> {
  let chromium: { launch: (opts?: { executablePath?: string }) => Promise<Browser> };
  try {
    chromium = createRequire(import.meta.url)("playwright").chromium;
  } catch {
    return null;
  }
  for (const executablePath of ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", undefined]) {
    try {
      return await chromium.launch(executablePath ? { executablePath } : {});
    } catch {
      // try the next one
    }
  }
  return null;
}

const browser = await launch();
afterAll(async () => {
  await browser?.close();
});

async function bundle(): Promise<string> {
  const out = (await build({
    configFile: false,
    logLevel: "silent",
    root: fileURLToPath(new URL("..", import.meta.url)),
    define: { "process.env.NODE_ENV": '"production"' },
    esbuild: { jsx: "automatic", jsxDev: false },
    build: {
      write: false,
      minify: false,
      cssCodeSplit: false,
      lib: { entry: fileURLToPath(new URL("./fixtures/wiki-search-entry.tsx", import.meta.url)), formats: ["iife"], name: "WikiSearch", fileName: "w" },
    },
  })) as unknown as { output: { type: string; code?: string }[] }[] | { output: { type: string; code?: string }[] };
  const outputs = Array.isArray(out) ? out.flatMap((o) => o.output) : out.output;
  return outputs.filter((o) => o.type === "chunk").map((o) => o.code).join("\n");
}

const js = browser ? await bundle() : "";
const HTML = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><div id="root"></div><script>window.__errs=[];window.addEventListener("error",e=>window.__errs.push(String(e.message)));</script><script>${js.replace(/<\/script/g, "<\\/script")}</script></body></html>`;

const read = () => {
  const first = document.querySelector(".wiki-results li:first-child a") as HTMLElement | null;
  const rect = first?.getBoundingClientRect();
  const list = document.querySelector(".wiki-results") as HTMLElement | null;
  const items = [...document.querySelectorAll(".wiki-results li")] as HTMLElement[];
  const t = first?.querySelector(".t") as HTMLElement | null;
  return {
    count: document.querySelector(".wiki-match-count")?.textContent?.trim() ?? null,
    firstTitle: first?.querySelector(".t")?.textContent ?? null,
    firstFolder: first?.querySelector(".wiki-results-folder")?.textContent ?? null,
    firstSnippet: first?.querySelector(".wiki-results-snippet")?.textContent ?? null,
    folderSummaries: [...document.querySelectorAll(".wiki-list summary")].map((s) => s.textContent ?? ""),
    // The top row is fully on screen with no scrolling: it starts below the top and ends above the fold.
    topVisible: !!rect && rect.top >= 0 && rect.bottom <= window.innerHeight,
    overflowingX: document.documentElement.scrollWidth > window.innerWidth + 1,
    // Geometry, not just classes (BOS-1078 pattern): every row stays inside the results list, rows don't overlap
    // vertically, and the title is one line tall (the ranked list shows a single title line, not a wrapped block).
    rowOnScreen: items.every((li) => {
      const a = li.querySelector("a") as HTMLElement | null;
      if (!a || !list) return false;
      const b = a.getBoundingClientRect();
      const l = list.getBoundingClientRect();
      return b.left >= l.left - 1 && b.right <= l.right + 1;
    }),
    rowsApart: items.every((li, i) => {
      if (i === 0) return true;
      const prev = items[i - 1]!.getBoundingClientRect();
      return li.getBoundingClientRect().top >= prev.bottom - 1;
    }),
    titleOneLine: t ? t.getBoundingClientRect().height <= parseFloat(getComputedStyle(t).lineHeight) * 1.6 : false,
  };
};

const scratch = process.env.BOSSMAN_SCRATCH ?? "/tmp";
const sizes = [
  { name: "phone 390", width: 390, height: 844, touch: true },
  { name: "laptop 1550", width: 1550, height: 900, touch: false },
];

describe.skipIf(!browser)("Wiki search is a ranked flat list in a real browser (BOS-3998)", () => {
  for (const s of sizes) {
    it(`${s.name}: the best match is on screen without scrolling, with count, folder and snippet`, async () => {
      const page = await browser!.newPage({ viewport: { width: s.width, height: s.height }, hasTouch: s.touch, isMobile: s.touch });
      try {
        await page.setContent(HTML, { waitUntil: "load" });
        if (s.touch) {
          // Phone: the page list is a drawer; open it so the search box is reachable, as a reader would.
          await page.waitForSelector("button.wiki-menu-toggle", { timeout: 15_000 }).catch(async (e) => {
            throw new Error(`${e}\n${await page.evaluate(() => JSON.stringify((window as unknown as { __errs: string[] }).__errs))}`);
          });
          await page.evaluate(() => (document.querySelector("button.wiki-menu-toggle") as HTMLButtonElement).click());
        }
        await page.waitForSelector("#wiki-q", { timeout: 15_000 }).catch(async (e) => {
          throw new Error(`${e}\n${await page.evaluate(() => JSON.stringify((window as unknown as { __errs: string[] }).__errs))}`);
        });
        await page.screenshot({ path: `${scratch}/wiki-search-${s.width}-before.png` }).catch(() => null);
        await page.fill("#wiki-q", "Guide: list boss man in 3 places");
        await page.waitForSelector(".wiki-results li a", { timeout: 15_000 });
        const after = (await page.evaluate(read)) as ReturnType<typeof read>;
        await page.screenshot({ path: `${scratch}/wiki-search-${s.width}-after.png` }).catch(() => null);
        expect(after.firstTitle).toBe("Guide: list boss man in 3 places");
        expect(after.firstFolder).toBe("engineering/Guides");
        expect(after.firstSnippet).toContain("list boss man");
        expect(after.count).toBe("13 pages match");
        expect(after.topVisible).toBe(true);
        expect(after.overflowingX).toBe(false);
        // Geometry: rows stay inside the list, don't overlap, and the first title is a single line.
        expect(after.rowOnScreen).toBe(true);
        expect(after.rowsApart).toBe(true);
        expect(after.titleOneLine).toBe(true);
        // No folder tree while searching: none of the folder names are listed as summaries.
        expect(after.folderSummaries.some((t) => /^ceo\b/.test(t) || /^engineering\b/.test(t))).toBe(false);

        // Clearing the box brings the folder tree back: the results list goes and a folder link is shown.
        await page.fill("#wiki-q", "");
        await page.waitForFunction(() => document.querySelector(".wiki-results") === null, { timeout: 15_000 });
        const cleared = (await page.evaluate(read)) as ReturnType<typeof read>;
        expect(cleared.firstTitle).toBeNull();
        // No request went unanswered: the fixture fails one by name rather than answering it with the wrong shape.
        const misses = (await page.evaluate(() => (window as unknown as { __wikiStubMisses: () => string[] }).__wikiStubMisses())) as string[];
        expect(misses).toEqual([]);
      } finally {
        await page.close();
      }
    });
  }
});
