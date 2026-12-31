// BOS-3517: the Company-wide lessons list fits the owner's desktop (Safari 1550) and a 380 px phone in every
// state the ticket names: filled rows (text, approval date, Remove), the plain empty line, and an error.
// Renders the real component markup with the real styles.css in a headless browser and measures it.
//
// Skipped, not failed, where no browser is installed (CI's web-browser job fails on a skip).
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { CompanyLessonsCard } from "../src/components/CompanyLessons";

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

type Page = {
  setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>;
  evaluate: <T, A>(fn: (arg: A) => T, arg?: A) => Promise<T>;
  screenshot: (opts: { path: string; fullPage?: boolean }) => Promise<unknown>;
  close: () => Promise<void>;
};
type Browser = {
  newPage: (opts?: { viewport?: { width: number; height: number }; deviceScaleFactor?: number; hasTouch?: boolean; isMobile?: boolean }) => Promise<Page>;
  close: () => Promise<void>;
};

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
const scratch = process.env.BOSSMAN_SCRATCH;
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `company-lessons-${name}.png`) : null);

const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
const rows = [
  { text: "Run the migration check locally before approving changes to the data model.", approvedAt: ago(26) },
  { text: "Keep secrets out of logs, test output and ticket replies.", approvedAt: ago(7) },
];

const html = (state: "filled" | "empty" | "error") =>
  `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main">${renderToStaticMarkup(
    <CompanyLessonsCard
      lessons={state === "empty" ? [] : rows}
      error={state === "error" ? "Something went wrong (code 500). Try again." : null}
      onRemove={() => undefined}
    />,
  )}</main></body></html>`;

const read = (state: "filled" | "empty" | "error") => {
  const card = document.querySelector('[data-testid="company-lessons"]') as HTMLElement | null;
  const list = document.querySelectorAll('[data-testid="company-lesson-row"]');
  const buttons = [...document.querySelectorAll('[data-testid="company-lesson-row"] button')];
  const empty = document.querySelector('[data-testid="company-lessons-empty"]') as HTMLElement | null;
  const alert = document.querySelector('[role="alert"]') as HTMLElement | null;
  return {
    state,
    hasCard: !!card,
    rowCount: list.length,
    buttonCount: buttons.length,
    insideRows: [...list].every((li) => {
      const box = li.getBoundingClientRect();
      return [...li.querySelectorAll("button")].every((b) => {
        const br = b.getBoundingClientRect();
        return br.left >= box.left - 0.5 && br.right <= box.right + 0.5 && br.top >= box.top - 0.5 && br.bottom <= box.bottom + 0.5;
      });
    }),
    minButtonHeight: buttons.length ? Math.min(...buttons.map((b) => b.getBoundingClientRect().height)) : null,
    rowOverflow: [...list].reduce((n, li) => Math.max(n, (li as HTMLElement).scrollWidth - (li as HTMLElement).clientWidth), 0),
    cardOverflow: card ? card.scrollWidth - card.clientWidth : 0,
    docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    emptyText: empty?.innerText ?? null,
    alertText: alert?.innerText ?? null,
  };
};

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1000 }, deviceScaleFactor: 2 },
  { name: "phone-380", viewport: { width: 380, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("the Company-wide lessons list in a real browser (BOS-3517)", () => {
  for (const d of devices) {
    for (const state of ["filled", "empty", "error"] as const) {
      it(`${d.name} · ${state}: fits with no sideways scroll and shows the state`, async () => {
        const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
        try {
          await page.setContent(html(state), { waitUntil: "load" });
          const got = await page.evaluate(read, state);
          expect(got.hasCard).toBe(true);
          expect(got.rowOverflow).toBeLessThanOrEqual(1);
          expect(got.cardOverflow).toBeLessThanOrEqual(1);
          expect(got.docOverflow).toBeLessThanOrEqual(1);
          if (state === "empty") {
            expect(got.rowCount).toBe(0);
            expect(got.emptyText).toContain("No company-wide lessons yet.");
          } else {
            expect(got.rowCount).toBe(2);
            expect(got.buttonCount).toBe(2);
            expect(got.insideRows).toBe(true);
            if (d.name === "phone-380") expect(got.minButtonHeight!).toBeGreaterThanOrEqual(43.5);
          }
          if (state === "error") expect(got.alertText).toContain("Something went wrong");
          const path = await shotPath(`${state}-${d.name}`);
          if (path) await page.screenshot({ path, fullPage: true });
        } finally {
          await page.close();
        }
      });
    }
  }
});
