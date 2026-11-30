import { mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { WRAP_CANCEL_LINK, WRAP_CANCEL_WORDS } from "@boss-man/shared";
import { wrapUpBannerText } from "../src/pages/settings/updates";

// BOS-3139: the no-update wrap-up banner names Settings → Server and runner → Updates and links there (where the Cancel
// wrap-up button is). The server always sends the wrap-up's tie, so the live banner is the tied-to-nothing case of
// wrapUpWords, rendered by the same wrapUpBannerText the every-page banner uses. This renders that markup with the real
// styles.css in headless Chromium at the owner's two desktop widths and a 380 px phone, and measures: the page name is one
// link inside the banner, fits the width, and the banner grows to a few lines on the phone rather than running off. The
// server and runner wrap-up banners have no link and measure as before.
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

type Page = {
  setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>;
  evaluate: <T>(fn: () => T) => Promise<T>;
  screenshot: (opts: { path: string; fullPage?: boolean }) => Promise<unknown>;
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

const out = process.env.BOSSMAN_SCRATCH;
const T = (hhmm: string) => `2026-11-30T${hhmm}:00.000Z`;
const NOW = Date.parse(T("18:00"));

type Case = { name: string; m: Parameters<typeof wrapUpBannerText>[0] };
// The live case: the server sends wrapTie for every wrap-up (maintenance.ts), and tieView gives a wrap-up tied to nothing
// just its start and lift time. 165 minutes earlier so both are on the same day for the clock format.
const CASES: Case[] = [
  { name: "no-update", m: { runs: 1, wrapSince: T("15:15"), wrapForUpdate: "none", wrapTie: { since: T("15:15"), liftsAt: T("16:15") } } },
  { name: "server", m: { runs: 1, wrapTie: { since: T("15:15"), server: { approvedAt: T("15:10"), stage: "approved" } } } },
  { name: "runner", m: { runs: 1, wrapTie: { since: T("15:15"), runner: { queuedAt: T("15:10"), stage: "queued" } } } },
];

const pageHtml = (m: Parameters<typeof wrapUpBannerText>[0]) =>
  `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><div class="app"><main><p class="banner" role="status" style="margin:0 0 16px"><span data-testid="banner">${renderToStaticMarkup(wrapUpBannerText(m, NOW))}</span></p></main></div></body></html>`;

const read = () => {
  const banner = document.querySelector('[data-testid="banner"]')!;
  // The real banner paragraph around the measure, so the box width is the one the page gives it (no inline shrink).
  const box = banner.closest("p")!;
  const link = banner.querySelector("a");
  const b = box.getBoundingClientRect();
  const l = link?.getBoundingClientRect();
  const lineHeight = parseFloat(getComputedStyle(banner).lineHeight) || 20;
  return {
    text: banner.textContent ?? "",
    hasLink: !!link,
    href: link?.getAttribute("href") ?? null,
    linkText: link?.textContent ?? "",
    lines: Math.round(banner.getBoundingClientRect().height / lineHeight),
    linkInside: !!l && l.left >= b.left - 1 && l.right <= b.right + 1 && l.top >= b.top - 1 && l.bottom <= b.bottom + 1,
    bannerFits: b.left >= 0 && b.right <= document.documentElement.clientWidth + 1,
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
};

describe.skipIf(!browser)("the no-update wrap-up banner names and links the Updates page (BOS-3139)", () => {
  for (const w of [{ name: "brave-1667", width: 1667, height: 724 }, { name: "safari-1550", width: 1550, height: 1611 }, { name: "phone-380", width: 380, height: 844 }]) {
    for (const c of CASES) {
      it(`${w.name} ${c.name}: ${c.name === "no-update" ? "the page name is one link to #/settings/updates, inside the banner" : "plain words with no link, as before"}`, async () => {
        const page = await browser!.newPage({ viewport: { width: w.width, height: w.height } });
        try {
          await page.setContent(pageHtml(c.m), { waitUntil: "load" });
          const got = await page.evaluate(read);
          if (c.name === "no-update") {
            expect(got.hasLink).toBe(true);
            expect(got.href).toBe(WRAP_CANCEL_LINK);
            expect(got.linkText).toBe(WRAP_CANCEL_WORDS);
            expect(got.text).toContain(`press Cancel wrap-up on ${WRAP_CANCEL_WORDS}.`);
            expect(got.text).not.toMatch(/press Cancel wrap-up on Settings → Server and runner\./);
            expect(got.linkInside).toBe(true);
          } else {
            expect(got.hasLink).toBe(false);
            expect(got.text).toContain(`Wrapping up for the ${c.name} update`);
          }
          expect(got.bannerFits).toBe(true);
          expect(got.overflow).toBeLessThanOrEqual(0);
          // The banner always wraps inside its box: it never runs off to the side even on the narrow phone. The linked page
          // name is longer than the menu group it replaces, so on the phone this one banner takes a couple of lines more.
          if (w.width >= 500) expect(got.lines).toBeLessThanOrEqual(2);
          else expect(got.lines).toBeLessThanOrEqual(7);
          if (out) {
            mkdirSync(out, { recursive: true });
            await page.screenshot({ path: path.join(out, `bos-3139-${w.name}-${c.name}.png`), fullPage: true });
          }
        } finally {
          await page.close();
        }
      });
    }
  }
});
