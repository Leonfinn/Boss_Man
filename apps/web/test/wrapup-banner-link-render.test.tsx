import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterAll, describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { wrapUpBannerText } from "../src/pages/settings/updates";

// BOS-3139: the no-update wrap-up banner names Settings → Server and runner → Updates and links there (where the Cancel
// wrap-up button is). This renders the real banner markup with the real styles.css in headless Chromium at the owner's two
// desktop widths and a 380 px phone, and measures: the link is inside the banner, fits the width, and the banner grows to
// exactly two lines on the phone (the extra line is the link wrapping with its words) rather than running off. The server
// and runner wrap-up banners have no link and measure as before.
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

type Page = {
  setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>;
  evaluate: <T>(fn: () => T) => Promise<T>;
  close: () => Promise<void>;
};
type Browser = { newPage: (opts?: { viewport?: { width: number; height: number } }) => Promise<Page>; close: () => Promise<void> };

const launch = async (): Promise<Browser | null> => {
  let chromium: { launch: (opts?: { executablePath?: string; args?: string[] }) => Promise<Browser> };
  try {
    chromium = createRequire(import.meta.url)("playwright").chromium;
  } catch {
    return null;
  }
  const args = ["--no-sandbox", "--disable-dev-shm-usage"];
  for (const executablePath of ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", undefined]) {
    try {
      return await chromium.launch(executablePath ? { executablePath, args } : { args });
    } catch {
      // try the next one
    }
  }
  return null;
};

const browser = await launch();
afterAll(async () => {
  await browser?.close();
});

const iso = (minFromNow: number) => new Date(Date.parse("2026-11-30T18:00:00.000Z") + minFromNow * 60_000).toISOString();
const m = (wrapForUpdate: "server" | "runner" | "none") => ({ runs: 1, wrapSince: iso(-15), wrapForUpdate });

const pageHtml = (wrapForUpdate: "server" | "runner" | "none") =>
  `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><div class="app"><main><p class="banner" role="status" data-testid="banner" style="margin:0 0 16px">${renderToStaticMarkup(createElement("span", null, wrapUpBannerText(m(wrapForUpdate), Date.parse("2026-11-30T18:00:00.000Z"))))}</p></main></div></body></html>`;

const read = () => {
  const banner = document.querySelector('[data-testid="banner"]')!;
  const link = banner.querySelector("a");
  const b = banner.getBoundingClientRect();
  const l = link?.getBoundingClientRect();
  const lineHeight = (() => {
    const h = getComputedStyle(banner).lineHeight;
    return h.endsWith("px") ? parseFloat(h) : b.height;
  })();
  return {
    text: banner.textContent ?? "",
    hasLink: !!link,
    href: link?.getAttribute("href") ?? null,
    linkText: link?.textContent ?? "",
    textHeight: banner.clientHeight - 20,
    lineHeight,
    linkInside: !!l && l.left >= b.left - 1 && l.right <= b.right + 1 && l.top >= b.top - 1 && l.bottom <= b.bottom + 1,
    bannerFits: b.left >= 0 && b.right <= document.documentElement.clientWidth + 1,
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
};

describe.skipIf(!browser)("the no-update wrap-up banner names and links the Updates page (BOS-3139)", () => {
  for (const w of [{ name: "brave-1667", width: 1667, height: 724 }, { name: "safari-1550", width: 1550, height: 1611 }, { name: "phone-380", width: 380, height: 844 }]) {
    it(`${w.name}: the words are one link to #/settings/updates, inside the banner, no sideways scroll`, async () => {
      const page = await browser!.newPage({ viewport: { width: w.width, height: w.height } });
      try {
        await page.setContent(pageHtml("none"), { waitUntil: "load" });
        const got = await page.evaluate(read);
        expect(got.hasLink).toBe(true);
        expect(got.href).toBe("#/settings/updates");
        expect(got.linkText).toBe("Settings → Server and runner → Updates");
        expect(got.text).toContain("cancel it on Settings → Server and runner → Updates.");
        expect(got.text).not.toMatch(/cancel it on Settings → Server and runner\./);
        expect(got.linkInside).toBe(true);
        expect(got.bannerFits).toBe(true);
        expect(got.overflow).toBeLessThanOrEqual(0);
        // Desktop: the sentence stays one line. On the phone it wraps (it did before too) but never runs off.
        if (w.width >= 500) expect(got.textHeight).toBeLessThanOrEqual(got.lineHeight * 1.5);
        else expect(got.textHeight).toBeLessThanOrEqual(got.lineHeight * 6);
      } finally {
        await page.close();
      }
    });
    for (const forUpdate of ["server", "runner"] as const) {
      it(`${w.name}: the ${forUpdate} wrap-up banner is plain words with no link, as before`, async () => {
        const page = await browser!.newPage({ viewport: { width: w.width, height: w.height } });
        try {
          await page.setContent(pageHtml(forUpdate), { waitUntil: "load" });
          const got = await page.evaluate(read);
          expect(got.hasLink).toBe(false);
          expect(got.text).toContain(`Wrapping up for the ${forUpdate} update`);
          expect(got.bannerFits).toBe(true);
          expect(got.overflow).toBeLessThanOrEqual(0);
          if (w.width >= 500) expect(got.textHeight).toBeLessThanOrEqual(got.lineHeight * 1.5);
          else expect(got.textHeight).toBeLessThanOrEqual(got.lineHeight * 6);
        } finally {
          await page.close();
        }
      });
    }
  }
});
