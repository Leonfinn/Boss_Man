// BOS-3715: finished tickets held behind one open ticket show that ticket at the top of the Merge queue, marked urgent
// only when the ticket is actually urgent (the owner or CEO may switch urgent off). Rendered from the real component
// with the real styles.css in a headless browser at the owner's two devices and a 380 px phone, seeding a long agent
// name and two rows so the card wraps; the real Merge queue page is also mounted with both urgent and non-urgent rows
// for proof shots. Skipped, not failed, where no browser or Vite is installed.
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { CrowdedBlockers, type CrowdedBlocker } from "../src/pages/MergeQueue";
import { API, launch, startVite, stubApi, type Browser, type Page } from "./real-page";

// Rendered from the real component with the real styles.css in a headless browser at the owner's two devices and a
// 380 px phone, seeding a long agent name and two rows so the card wraps. Skipped, not failed, where no browser is installed.
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const browser: Browser | null = await launch();
const server = browser ? await startVite() : null;
const can = !!(browser && server);
afterAll(async () => {
  await browser?.close();
  await server?.close();
});
const out = process.env.BOSSMAN_SCRATCH;

const rows: CrowdedBlocker[] = [
  { ticketId: "b1", ref: "APP-50", title: "Plan the export job so it survives a restart mid-run", state: "in_progress", assignee: "Bartholomew Featherstonehaugh", urgent: true, waitingFinished: 3, waitingRefs: ["APP-42", "APP-43", "APP-44"] },
  { ticketId: "b2", ref: "APP-51", title: "Decide the storage layout", state: "blocked", assignee: null, urgent: false, waitingFinished: 4, waitingRefs: ["APP-45", "APP-46", "APP-47", "APP-48"] },
];
const quietRows: CrowdedBlocker[] = rows.map((r) => ({ ...r, urgent: false }));

const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main">${renderToStaticMarkup(<CrowdedBlockers rows={rows} />)}<p id="after">next</p></main></body></html>`;
const quietHtml = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main">${renderToStaticMarkup(<CrowdedBlockers rows={quietRows} />)}<p id="after">next</p></main></body></html>`;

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
    rowTexts: [...(section?.querySelectorAll("[data-crowded-blocker]") ?? [])].map((el) => (el as HTMLElement).innerText),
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
    it(`${d.name}: the crowded blockers sit at the top with the urgent tag only on the urgent one, waiting count and assignee`, async () => {
      const page: Page = await browser!.newPage({ viewport: { width: d.width, height: d.height }, deviceScaleFactor: d.pixelRatio, hasTouch: d.touch, isMobile: d.touch });
      try {
        await page.setContent(html, { waitUntil: "load" });
        const got = await page.evaluate(read);
        expect(got.text).toContain("Finished work waiting on one ticket");
        expect(got.text).toContain("3 finished tickets wait on this one (APP-42, APP-43 and APP-44). It is in progress. Assigned to Bartholomew Featherstonehaugh.");
        expect(got.text).toContain("4 finished tickets wait on this one (APP-45, APP-46, APP-47 and APP-48). It is blocked. Nobody is assigned.");
        expect(got.tags).toEqual(["urgent"]);
        expect(got.rowTexts[0]).toContain("urgent");
        expect(got.rowTexts[1]).not.toContain("urgent");
        expect(got.links).toEqual(["#/tickets/b1", "#/tickets/b2"]);
        expect(got.aboveNext).toBe(true);
        expect(got.overflow).toBeLessThanOrEqual(1);
        expect(got.inside).toBe(true);
        if (out) {
          mkdirSync(out, { recursive: true });
          await page.screenshot({ path: path.join(out, `bos3715-merge-queue-crowded-${d.name}.png`), fullPage: true });
        }

        // No ticket is urgent (the owner or CEO switched it off, or the sweep has not run): no tag and no "marked urgent".
        await page.setContent(quietHtml, { waitUntil: "load" });
        const quiet = await page.evaluate(read);
        expect(quiet.tags).toEqual([]);
        expect(quiet.text).not.toContain("marked urgent");
        expect(quiet.rowTexts.every((t: string) => !t.includes("urgent"))).toBe(true);
        expect(quiet.aboveNext).toBe(true);
        expect(quiet.overflow).toBeLessThanOrEqual(1);
      } finally {
        await page.close();
      }
    });
  }
});

describe("CrowdedBlockers stage words (BOS-3711)", () => {
  it("an owner-waiting crowded blocker reads waiting for you, and a passed review reads approved, waiting to merge", () => {
    const owner = renderToStaticMarkup(
      <CrowdedBlockers rows={[{ ...rows[0]!, state: "blocked", reviewStage: null, waitingOnOwner: true }]} />,
    );
    expect(owner).toContain("It is waiting for you. Assigned to Bartholomew Featherstonehaugh.");
    expect(owner).not.toContain("It is blocked");
    const merging = renderToStaticMarkup(
      <CrowdedBlockers rows={[{ ...rows[0]!, state: "review", reviewStage: "merging", waitingOnOwner: false }]} />,
    );
    expect(merging).toContain("It is approved, waiting to merge. Assigned to Bartholomew Featherstonehaugh.");
  });
});

const queueApi = (crowdedBlockers: CrowdedBlocker[]) => ({
  ...API,
  "/api/companies/c1/merge-queue": { companyId: "c1", slots: 2, running: [], waiting: [], recent: [], waitingCount: 0, lineCount: 0, crowdedBlockers },
  "/api/companies/c1/check-queue": { slots: 2, running: 0, rows: [], finished: [] },
});

describe.skipIf(!can)("Merge queue page crowded blockers (BOS-3715, real page)", () => {
  for (const d of devices) {
    it(`${d.name}: the real Merge queue page shows the section above the queue, urgent and non-urgent`, async () => {
      const page: Page = await browser!.newPage({ viewport: { width: d.width, height: d.height }, deviceScaleFactor: d.pixelRatio, hasTouch: d.touch, isMobile: d.touch });
      try {
        await stubApi(page, queueApi(rows));
        await page.goto(`${server!.resolvedUrls.local[0]}#merge-queue/c1`, { waitUntil: "domcontentloaded" });
        const section = page.locator('[data-crowded-blockers="true"]');
        await section.waitFor({ timeout: 15_000 });
        const text = (await section.innerText()) as string;
        expect(text).toContain("Finished work waiting on one ticket");
        expect(text).toContain("3 finished tickets wait on this one");
        expect(await section.locator(".tag").allInnerTexts()).toEqual(["urgent"]);
        if (out) {
          mkdirSync(out, { recursive: true });
          await page.screenshot({ path: path.join(out, `bos3715-merge-queue-page-${d.name}.png`), fullPage: true });
        }
        await stubApi(page, queueApi(quietRows));
        await page.reload({ waitUntil: "domcontentloaded" });
        await section.waitFor({ timeout: 15_000 });
        expect((await section.innerText()) as string).not.toContain("marked urgent");
        expect(await section.locator(".tag").count()).toBe(0);
        if (out) {
          await page.screenshot({ path: path.join(out, `bos3715-merge-queue-page-quiet-${d.name}.png`), fullPage: true });
        }
      } finally {
        await page.close();
      }
    });
  }
});
