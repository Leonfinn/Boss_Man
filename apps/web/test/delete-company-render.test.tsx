import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import type { Company } from "../src/api";
import { DeleteCompany } from "../src/pages/settings/DeleteCompany";
import { contentEdgeProblems } from "./content-edge";

// A rendering check of Settings → Delete a company (BOS-3869). It renders the real page, with a company chosen so the
// confirmation shows, to markup with the real styles.css and reads it in a headless browser at the owner's two devices
// (Safari 1550 wide, the Brave foldable 1667×724) and a phone width. It checks the confirmation names the company and
// says what goes and what stays, the name field and the Delete button are on screen and inside the card, the button
// reads as a danger button (red, not the plain or accent one), and no line runs off the card.
//
// Skipped, not failed, where no browser is installed (CI's web-browser job fails on a skip).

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

// Opt-in proof: with BOSSMAN_SCRATCH set, a full-page screenshot per device. Never a repo file.
const scratch = process.env.BOSSMAN_SCRATCH;
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `delete-company-${name}.png`) : null);

// Made-up companies; the long name checks wrapping.
const here = { id: "c1", name: "Main Co" } as Company;
const trial = { id: "c2", name: "Trial company for the BOS-3266 throwaway install with a long name" } as Company;

const pageHtml = (body: string) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main"><div class="set-page">${body}</div></main></body></html>`;
const html = pageHtml(renderToStaticMarkup(<DeleteCompany companies={[here, trial]} current={here} onChanged={() => {}} initialPick="c2" />));
const startedAt = new Date().toISOString();
const stuckPending = [{ companyId: "c2", name: trial.name, startedAt, step: "removing its runner and its folder on the server", error: "Couldn't reach the launcher", running: false }];
const runningPending = [{ companyId: "c2", name: trial.name, startedAt, step: "removing its runner and its folder on the server", error: null, running: true }];
const htmlStuck = pageHtml(renderToStaticMarkup(<DeleteCompany companies={[here, trial]} current={here} onChanged={() => {}} initialPending={stuckPending} />));
const htmlRunning = pageHtml(renderToStaticMarkup(<DeleteCompany companies={[here, trial]} current={here} onChanged={() => {}} initialPending={runningPending} />));
const htmlEmpty = pageHtml(renderToStaticMarkup(<DeleteCompany companies={[here]} current={here} onChanged={() => {}} />));

const read = () => {
  const card = document.querySelector("section.card") as HTMLElement;
  const box = card.getBoundingClientRect();
  const within = (el: Element | null) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.left >= box.left - 0.5 && r.right <= box.right + 0.5;
  };
  const button = card.querySelector("button[type=submit]") as HTMLElement;
  const plain = document.createElement("button");
  plain.className = "btn";
  card.appendChild(plain);
  const plainColour = getComputedStyle(plain).color;
  plain.remove();
  return {
    text: card.innerText,
    pick: within(card.querySelector("#delete-company-pick")),
    name: within(card.querySelector("#delete-company-name")),
    button: within(button),
    buttonText: button.innerText,
    buttonColour: getComputedStyle(button).color,
    plainColour,
    overflow: card.scrollWidth - card.clientWidth,
  };
};

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("Delete a company in a real browser (BOS-3869)", () => {
  for (const d of devices) {
    it(`${d.name}: the confirmation names the company, says what goes and stays, and its controls sit inside the card`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(html, { waitUntil: "load" });
        const got = await page.evaluate(read);
        expect(got.text).toContain(`Deleting ${trial.name} removes, for good:`);
        expect(got.text).toContain("its runner and network guard containers");
        expect(got.text).toContain("It does not touch:");
        expect(got.text).toContain("database backups");
        expect(got.text).toContain("There is no undo except restoring a database backup.");
        expect(got.text).not.toContain("Main Co\n");
        expect([got.pick, got.name, got.button]).toEqual([true, true, true]);
        expect(got.buttonText).toBe(`Delete ${trial.name}`);
        expect(got.buttonColour).not.toBe(got.plainColour);
        expect(got.overflow).toBeLessThanOrEqual(1);
        // The text also stays inside the card's padding, not just its border (BOS-3552; docs/28). The button's screen-reader
        // line (.sr-only: clipped to 1px, never seen) is taken out first: its unclipped text box would count as running off.
        await page.evaluate(() => document.querySelectorAll(".sr-only").forEach((e) => e.remove()));
        expect(await page.evaluate(contentEdgeProblems, { boxSelector: "section.card" })).toEqual([]);
        const path = await shotPath(d.name);
        if (path) await page.screenshot({ path, fullPage: true });
      } finally {
        await page.close();
      }
    });

    it(`${d.name}: the failed, running and empty states stay inside their cards`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        for (const [state, source, needle, shot] of [
          ["stuck", htmlStuck, "It stopped at removing its runner and its folder on the server: Couldn't reach the launcher. The company is paused meanwhile.", "stuck"],
          ["running", htmlRunning, "It is at: removing its runner and its folder on the server.", "running"],
          ["empty", htmlEmpty, "This is the only company, so there is nothing to delete.", "empty"],
        ] as const) {
          await page.setContent(source, { waitUntil: "load" });
          const got = await page.evaluate(() => {
            const cards = [...document.querySelectorAll("section.card")] as HTMLElement[];
            return {
              text: cards.map((c) => c.innerText).join("\n"),
              overflow: cards.map((c) => c.scrollWidth - c.clientWidth),
              buttonsInCard: cards.every((c) => [...c.querySelectorAll("button")].every((b) => {
                const br = b.getBoundingClientRect();
                const cr = c.getBoundingClientRect();
                return br.width > 0 && br.height > 0 && br.left >= cr.left - 0.5 && br.right <= cr.right + 0.5;
              })),
            };
          });
          expect(got.text, state).toContain(needle);
          expect(got.overflow.every((n) => n <= 1), state).toBe(true);
          expect(got.buttonsInCard, state).toBe(true);
          // The failed state offers both ways forward.
          if (state === "stuck") {
            expect(got.text).toContain("Try again");
            expect(got.text).toContain("Keep this company");
          } else {
            expect(got.text).not.toContain("Try again");
          }
          await page.evaluate(() => document.querySelectorAll(".sr-only").forEach((e) => e.remove()));
          expect(await page.evaluate(contentEdgeProblems, { boxSelector: "section.card" }), state).toEqual([]);
          const path = await shotPath(`${state}-${d.name}`);
          if (path) await page.screenshot({ path, fullPage: true });
        }
      } finally {
        await page.close();
      }
    });
  }
});
