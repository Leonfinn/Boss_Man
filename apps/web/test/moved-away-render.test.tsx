import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { RoleFact } from "../src/pages/settings/ThisHost";

// BOS-4041: Settings → Server shows when this copy is held back on purpose because it was moved to another machine,
// and how to lift it. The real RoleFact is rendered with the real styles.css in a headless browser at the owner's two
// devices and a phone width: the words must be on screen and nothing may run off the box.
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
const reason =
  'this copy was moved away on 2026-12-09 and stays on standby on purpose, so no agents, merges or runners start from it. Only if you are rolling the move back to this machine: run the "Clearing the mark" command in the move guide (docs/21-move-to-new-host.md) on this machine';
const page = (inner: string) => `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body><main class="main"><section class="card"><dl class="facts" data-testid="server-role">${inner}</dl></section></main></body></html>`;
const held = page(renderToStaticMarkup(<RoleFact role="standby" standbyReason={reason} />));
const plainStandby = page(renderToStaticMarkup(<RoleFact role="standby" standbyReason={null} />));

const read = () => {
  const dl = document.querySelector('[data-testid="server-role"]') as HTMLElement;
  const note = document.querySelector('[data-testid="moved-away-note"]') as HTMLElement | null;
  const dd = dl.querySelector("dd") as HTMLElement;
  const r = (e: Element) => e.getBoundingClientRect();
  return {
    text: dl.innerText,
    note: note?.innerText ?? null,
    ddOverflow: dd.scrollWidth - dd.clientWidth,
    pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    noteInsideBox: note ? r(note).left >= r(dd).left - 0.5 && r(note).right <= r(dd).right + 0.5 && r(note).bottom <= r(dd).bottom + 0.5 : null,
    noteHeight: note ? r(note).height : 0,
  };
};

describe.skipIf(!browser)("Settings → Server: a copy held back after a move, in a real browser (BOS-4041)", () => {
  for (const dev of [
    { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
    { name: "brave-1667", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3 },
    { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 },
  ]) {
    it(`${dev.name}: says it is held on purpose and how to lift it, inside the box`, async () => {
      const p = await browser!.newPage({ viewport: dev.viewport, deviceScaleFactor: dev.deviceScaleFactor });
      try {
        await p.setContent(held, { waitUntil: "load" });
        const got = await p.evaluate(read);
        expect(got.text).toContain("Held back on purpose: this copy was moved to another machine");
        expect(got.text).not.toContain("another copy is in charge");
        expect(got.note).toContain("This copy was moved away on 2026-12-09");
        expect(got.note).toContain('"Clearing the mark" command in the move guide');
        expect(got.noteHeight).toBeGreaterThan(0);
        expect(got.noteInsideBox).toBe(true);
        expect(got.ddOverflow).toBeLessThanOrEqual(1);
        expect(got.pageOverflow).toBeLessThanOrEqual(1);
        if (scratch) await p.screenshot({ path: `${scratch}/moved-away-${dev.name}.png`, fullPage: true });
      } finally {
        await p.close();
      }
    });
  }

  it("an ordinary standby copy keeps the old wording and shows no note", async () => {
    const p = await browser!.newPage({ viewport: { width: 1550, height: 900 } });
    try {
      await p.setContent(plainStandby, { waitUntil: "load" });
      const got = await p.evaluate(read);
      expect(got.text).toContain("Standing by: another copy is in charge");
      expect(got.note).toBeNull();
    } finally {
      await p.close();
    }
  });
});
