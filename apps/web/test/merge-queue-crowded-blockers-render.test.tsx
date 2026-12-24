import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { CrowdedBlockers, type CrowdedBlocker } from "../src/pages/MergeQueue";
import { launch, type Browser, type Page } from "./real-page";

// BOS-3715: finished tickets held behind one open ticket show that ticket at the top of the Merge queue, marked urgent.
// Rendered from the real component with the real styles.css in a headless browser at the owner's two devices and a
// 380 px phone, seeding a long agent name and two rows so the card wraps. Skipped, not failed, where no browser is installed.
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const browser: Browser | null = await launch();
afterAll(async () => {
  await browser?.close();
});
const out = process.env.BOSSMAN_SCRATCH;

const rows: CrowdedBlocker[] = [
  { ticketId: "b1", ref: "APP-50", title: "Plan the export job so it survives a restart mid-run", state: "in_progress", assignee: "Bartholomew Featherstonehaugh", waitingFinished: 3, waitingRefs: ["APP-42", "APP-43", "APP-44"] },
  { ticketId: "b2", ref: "APP-51", title: "Decide the storage layout", state: "blocked", assignee: null, waitingFinished: 4, waitingRefs: ["APP-45", "APP-46", "APP-47", "APP-48"] },
];

const html = `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body><main class="main">${renderToStaticMarkup(<CrowdedBlockers rows={rows} />)}<p id="after">next</p></main></body></html>`;

const read = () => {
  const section = document.querySelector('[data-crowded-blockers="true"]') as HTMLElement | null;
  const after = document.getElementById("after")!.getBoundingClientRect();
  const box = section?.getBoundingClientRect();
  return {
    text: section?.innerText ?? "",
    aboveNext: !!box && box.bottom <= after.top + 0.5,
    overflow: section ? section.scrollWidth - section.clientWidth : 0,
    links: [...(section?.querySelectorAll('[data-crowded-blocker] a') ?? [])].map((a) => a.getAttribute("href")),
    tags: [...(section?.querySelectorAll('[data-crowded-blocker] .tag') ?? [])].map((el) => (el as HTMLElement).innerText),
    inside: !section || !box || [...(section.querySelectorAll("article, p, h2") as NodeListOf<HTMLElement>)].every((el) => {
      const r = el.getBoundingClientRect();
      return r.left >= box.left - 0.5 && r.right <= box.right + 0.5;
    }),
  };
};

const devices = [
  { name: "brave-foldable-1667x724", width: 1667, height: 724, pixelRatio: 3, touch: true },
  { name: "safari-1550x1611", width: 1550, height: 1611, pixelRatio: 2, touch: false },
  { name: "phone-380", width: 380, height: 844, pixelRatio: 2, touch: true },
];

describe.skipIf(!browser)("Merge queue crowded blocker section (BOS-3715)", () => {
  for (const d of devices) {
    it(`${d.name}: the crowded blockers sit at the top with the urgent tag, waiting count and assignee`, async () => {
      const page: Page = await browser!.newPage({ viewport: { width: d.width, height: d.height }, deviceScaleFactor: d.pixelRatio, hasTouch: d.touch, isMobile: d.touch });
      try {
        await page.setContent(html, { waitUntil: "load" });
        const got = await page.evaluate(read);
        expect(got.text).toContain("Finished work waiting on one ticket");
        expect(got.text).toContain("3 finished tickets wait on this one (APP-42, APP-43 and APP-44). It is in progress with Bartholomew Featherstonehaugh.");
        expect(got.text).toContain("4 finished tickets wait on this one (APP-45, APP-46, APP-47 and APP-48). It is Blocked, with nobody assigned.");
        expect(got.tags).toEqual(["urgent", "urgent"]);
        expect(got.links).toEqual(["#/tickets/b1", "#/tickets/b2"]);
        expect(got.aboveNext).toBe(true);
        expect(got.overflow).toBeLessThanOrEqual(1);
        expect(got.inside).toBe(true);
        if (out) {
          mkdirSync(out, { recursive: true });
          await page.screenshot({ path: path.join(out, `bos3715-merge-queue-crowded-${d.name}.png`), fullPage: true });
        }
      } finally {
        await page.close();
      }
    });
  }
});
