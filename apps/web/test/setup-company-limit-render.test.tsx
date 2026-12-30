import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import type { Company } from "../src/api";
import { CompanyStep } from "../src/pages/Setup";
import { contentEdgeProblems } from "./content-edge";

// A rendering check of the setup wizard's company step (BOS-3666). The step now carries a "Longest an agent may work
// in one go (minutes)" field, under the company's name and mission, so a new company starts with a run time limit. This renders the
// real component with the real styles.css and reads it in a headless browser at the owner's two devices (Safari 1550
// wide, the Brave foldable 1667×724) and a phone width. It checks the field and its Save button are on screen, the
// field sits inside its row, and nothing runs off the form or touches its padding.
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
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `setup-company-limit-${name}.png`) : null);

const company: Company = { id: "c1", name: "A very long company name, the kind a new owner might paste in", mission: "Research and write a monthly report on garden-centre trends for our customers.", paused: false, maxRunMinutes: 480, agents: [] };

const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main"><div class="page">${renderToStaticMarkup(<CompanyStep company={company} onCreated={() => {}} />)}</div></main></body></html>`;

/** What the owner sees in the company step, read from the rendered page. */
const read = () => {
  const field = document.getElementById("setup-run-limit") as HTMLInputElement | null;
  const label = document.querySelector('label[for="setup-run-limit"]') as HTMLLabelElement | null;
  const labelBox = label?.getBoundingClientRect() ?? null;
  const fieldBox = field?.getBoundingClientRect() ?? null;
  const save = [...document.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === "Save run time limit") as HTMLButtonElement | undefined;
  const saveBox = save?.getBoundingClientRect() ?? null;
  const form = document.querySelector("form") as HTMLFormElement | null;
  const formBox = form?.getBoundingClientRect() ?? null;
  // The label is above the input, and both the input and its Save sit inside the form, each on its own line.
  return {
    hasField: !!field,
    value: field?.value ?? null,
    hasLabel: (label?.innerText ?? "").includes("Longest an agent may work in one go (minutes)"),
    labelAbove: !!labelBox && !!fieldBox && labelBox.bottom <= fieldBox.top + 0.5,
    insideForm: !!formBox && !!fieldBox && !!saveBox && fieldBox.left >= formBox.left - 0.5 && fieldBox.right <= formBox.right + 0.5 && saveBox.right <= formBox.right + 0.5,
    saveVisible: !!saveBox && saveBox.width > 0 && saveBox.height > 0,
    formOverflow: form ? form.scrollWidth - form.clientWidth : 0,
  };
};

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("setup company step: the run time limit field (BOS-3666)", () => {
  for (const d of devices) {
    it(`${d.name}: the run time limit field and its Save are shown, inside the form, nothing runs off`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(html, { waitUntil: "load" });
        const got = await page.evaluate(read);
        expect(got.hasField).toBe(true);
        expect(got.value).toBe("480");
        expect(got.hasLabel).toBe(true);
        expect(got.labelAbove).toBe(true);
        expect(got.saveVisible).toBe(true);
        expect(got.insideForm).toBe(true);
        expect(got.formOverflow).toBeLessThanOrEqual(1);
        // No line in the form touches or crosses its padding.
        expect(await page.evaluate(contentEdgeProblems, { boxSelector: "form" })).toEqual([]);
        const path = await shotPath(d.name);
        if (path) await page.screenshot({ path, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
