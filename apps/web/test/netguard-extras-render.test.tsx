import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { ADDRESS_GUARD_UNPROVEN, ADDRESS_OPEN_ALLOWS, ADDRESS_SSH_ALLOWS } from "@boss-man/shared";
import { NetguardExtrasPanel, type ExtrasView } from "../src/pages/settings/ThisHost";

// A rendering check of Settings → This server → Network guard → Extra addresses for a company (BOS-3267). The real panel is
// rendered with the real styles.css in a headless browser at the owner's devices and a phone width: the list rows, the
// form fields and the Add button must be on screen, have a size, and stay inside the card (nothing runs off the side).
// Skipped, not failed, where no browser is installed (CI's web-browser job fails on a skip).

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

type Page = {
  setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>;
  evaluate: <T>(fn: () => T) => Promise<T>;
  screenshot: (opts: { path: string; fullPage?: boolean }) => Promise<unknown>;
  close: () => Promise<void>;
};
type Browser = { newPage: (opts?: { viewport?: { width: number; height: number }; deviceScaleFactor?: number }) => Promise<Page>; close: () => Promise<void> };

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
const d: ExtrasView = {
  extras: [
    { id: "x1", companyId: "c1", company: "Stainbeck", address: "192.168.1.50:8443", note: "NAS API", trusted: true, notAllowed: null },
    { id: "x2", companyId: "c1", company: "Stainbeck", address: "homeassistant.example.com:8123", note: "Home Assistant, the long note the owner typed to remember it", trusted: false, notAllowed: "Not allowed. Boss Man allows this name, but it now points at a private address on your home network." },
  ],
  companies: [
    { id: "c1", name: "Stainbeck" },
    { id: "c2", name: "A company with a rather long name" },
  ],
  limits: { perCompany: 20, noteLength: 80 },
};
const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main"><section class="card" style="display:flex;flex-direction:column;gap:14px">${renderToStaticMarkup(<NetguardExtrasPanel d={d} reload={() => undefined} unproven={["c1"]} />)}</section></main></body></html>`;

const read = () => {
  const root = document.querySelector('[data-testid="netguard-extras"]') as HTMLElement;
  const card = root.closest("section") as HTMLElement;
  const right = document.documentElement.clientWidth + 0.5;
  const box = (el: Element) => el.getBoundingClientRect();
  const fields = ["netguard-extra-company", "netguard-extra-address", "netguard-extra-note"].map((id) => document.getElementById(id) as HTMLElement);
  const add = [...root.querySelectorAll("button")].find((b) => b.textContent === "Add address") as HTMLElement;
  const remove = [...root.querySelectorAll("button")].filter((b) => b.textContent === "Remove");
  return {
    rows: root.querySelectorAll("li").length,
    removeButtons: remove.length,
    overflow: card.scrollWidth - card.clientWidth,
    fieldsSized: fields.every((f) => box(f).width > 40 && box(f).height > 10),
    fieldsInside: [...fields, add, ...remove].every((e) => box(e).right <= right && box(e).left >= -0.5),
    addSized: box(add).width > 40 && box(add).height > 10,
    text: root.innerText,
  };
};

describe.skipIf(!browser)("Extra addresses for a company in a real browser (BOS-3267)", () => {
  for (const dev of [
    { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
    { name: "brave-1667", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3 },
    { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 },
  ]) {
    it(`${dev.name}: the list and the form are on screen and stay inside the card`, async () => {
      const page = await browser!.newPage({ viewport: dev.viewport, deviceScaleFactor: dev.deviceScaleFactor });
      try {
        await page.setContent(html, { waitUntil: "load" });
        const got = await page.evaluate(read);
        expect(got.rows).toBe(2);
        expect(got.removeButtons).toBe(2);
        expect(got.text).toContain("Extra addresses for a company");
        expect(got.text).toContain("192.168.1.50:8443");
        expect(got.text).toContain("Not allowed. Boss Man allows this name");
        expect(got.text).toContain(ADDRESS_OPEN_ALLOWS);
        expect(got.text).toContain(ADDRESS_SSH_ALLOWS);
        expect(got.text).toContain(ADDRESS_GUARD_UNPROVEN);
        expect(got.fieldsSized).toBe(true);
        expect(got.addSized).toBe(true);
        expect(got.fieldsInside).toBe(true);
        expect(got.overflow).toBeLessThanOrEqual(1);
        if (scratch) await page.screenshot({ path: `${scratch}/netguard-extras-${dev.name}.png`, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
