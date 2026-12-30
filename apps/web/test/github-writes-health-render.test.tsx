import { readdirSync, readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { DeviceReport } from "@boss-man/shared";
import { GithubWritesLine, type GithubWriteHealthView } from "../src/pages/settings/System";
import { Running } from "../src/pages/MergeQueue";
import { contentEdgeProblems } from "./content-edge";
import { launch, type Browser, type Page } from "./real-page";

// BOS-4241: Playwright/Chromium rendering check (via real-page.ts) of the Server health card's
// GitHub writes block and the merge queue's budget-wait line, at laptop/recorded device profiles
// and phone width. Checks geometry (no overlap, no horizontal overflow, content inside padding).

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

const browser: Browser | null = await launch();
afterAll(async () => {
  await browser?.close();
});

const scratch = process.env.BOSSMAN_SCRATCH;
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `github-writes-health-${name}.png`) : null);

const populatedWrites: GithubWriteHealthView = {
  windowHours: 24,
  defaultCap: 40,
  total: 148,
  queued: 3,
  nextSlotAt: "2025-01-15T14:35:00.000Z",
  byToken: [
    {
      token: "GIT_CI_TOKEN",
      total: 124,
      lastHour: 40,
      cap: 40,
      queued: 3,
      nextSlotAt: "2025-01-15T14:35:00.000Z",
      counts: { push: 58, branch_delete: 49, rerun: 11, cancel: 6 },
    },
    {
      token: "GIT_TOKEN",
      total: 24,
      lastHour: 3,
      cap: 40,
      queued: 0,
      nextSlotAt: null,
      counts: { push: 0, branch_delete: 18, rerun: 4, cancel: 2 },
    },
  ],
};

const emptyWrites: GithubWriteHealthView = {
  windowHours: 24,
  defaultCap: 40,
  total: 0,
  queued: 0,
  nextSlotAt: null,
  byToken: [],
};

function healthHtml(writes: GithubWriteHealthView): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main">${renderToStaticMarkup(
    <section className="card" data-testid="card" style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      <h2 style={{ fontSize: 17, fontWeight: 600 }}>Server health</h2>
      <ul style={{ fontSize: 14, margin: 0, paddingLeft: 18, minWidth: 0 }}>
        <li>Last 24 hours (since the server started, if less): 0 queries cut off for running too long, 0 times the connection pool was full.</li>
        <GithubWritesLine writes={writes} />
        <li>No query is running over 60 seconds.</li>
      </ul>
    </section>,
  )}</main></body></html>`;
}

const mergeQueueHtml = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main">${renderToStaticMarkup(
  <Running
    rows={[
      {
        ticketId: "t1",
        ref: "BOS-4241",
        title: "One hourly cap on every GitHub write the server makes with the CI token",
        phase: "checking",
        startedAt: "2025-01-15T13:30:00.000Z",
        startedBy: "Boss Man",
        minutes: 10,
        what: "merge_check",
        slot: 1,
        overLimit: false,
        ciBudget: { since: "2025-01-15T13:35:00.000Z", nextSlotAt: "2025-01-15T14:35:00.000Z" },
      },
    ]}
    slots={2}
  />,
)}</main></body></html>`;

const profiles = (() => {
  const dir = new URL("./device-profiles/", import.meta.url);
  try {
    return readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => DeviceReport.parse(JSON.parse(readFileSync(new URL(f, dir), "utf8"))))
      .map((report) => {
        const r = report.readings.find((x) => x.afterScroll) ?? report.readings[0]!;
        return { name: report.label.replace(/[^a-z0-9]+/gi, "-").toLowerCase(), width: r.width, height: r.units?.dvh ?? r.height, deviceScaleFactor: r.pixelRatio, hasTouch: r.coarsePointer, isMobile: r.coarsePointer };
      });
  } catch {
    return [];
  }
})();

const devices = [
  ...profiles,
  { name: "laptop-1280", width: 1280, height: 800, deviceScaleFactor: 1, hasTouch: false, isMobile: false },
  { name: "phone-390", width: 390, height: 844, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
  { name: "phone-380", width: 380, height: 844, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("Server health GitHub writes card in a real browser (BOS-4241)", () => {
  for (const d of devices) {
    it(`${d.name}: populated GitHub writes card fits inside padding with no overlap or sideways scroll`, async () => {
      const page: Page = await browser!.newPage({ viewport: { width: d.width, height: d.height }, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(healthHtml(populatedWrites), { waitUntil: "load" });
        const edgeProblems = await page.evaluate(contentEdgeProblems, { boxSelector: ".card" });
        expect(edgeProblems).toEqual([]);
        const got = await page.evaluate(() => {
          const card = document.querySelector('[data-testid="card"]') as HTMLElement;
          const ci = document.querySelector('[data-testid="health-github-writes-GIT_CI_TOKEN"]') as HTMLElement;
          const main = document.querySelector('[data-testid="health-github-writes-GIT_TOKEN"]') as HTMLElement;
          const cardBox = card.getBoundingClientRect();
          const ciBox = ci.getBoundingClientRect();
          const mainBox = main.getBoundingClientRect();
          return {
            text: (document.querySelector('[data-testid="health-github-writes"]') as HTMLElement).innerText,
            ciRight: ciBox.right,
            mainRight: mainBox.right,
            cardRight: cardBox.right,
            noOverlap: mainBox.top >= ciBox.bottom - 0.5,
            scrollOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          };
        });
        expect(got.text).toContain("GIT_CI_TOKEN");
        expect(got.text).toContain("GIT_TOKEN");
        expect(got.text).toContain("Pushes: 58 · Deletes: 49 · Re-runs: 11 · Cancels: 6");
        expect(got.text).toContain("3 waiting for GitHub budget, next slot at 14:35 UTC");
        expect(got.noOverlap).toBe(true);
        expect(got.ciRight).toBeLessThanOrEqual(got.cardRight + 0.5);
        expect(got.mainRight).toBeLessThanOrEqual(got.cardRight + 0.5);
        expect(got.scrollOverflow).toBeLessThanOrEqual(1);
        const path = await shotPath(d.name);
        if (path) await page.screenshot({ path, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }

  it("phone-380: empty state and merge-queue budget-wait line fit inside card padding", async () => {
    const page: Page = await browser!.newPage({ viewport: { width: 380, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
    try {
      await page.setContent(healthHtml(emptyWrites), { waitUntil: "load" });
      expect(await page.evaluate(contentEdgeProblems, { boxSelector: ".card" })).toEqual([]);
      const emptyText = await page.evaluate(() => (document.querySelector('[data-testid="health-github-writes"]') as HTMLElement).innerText);
      expect(emptyText).toContain("none yet (default cap 40/hour per token)");

      await page.setContent(mergeQueueHtml, { waitUntil: "load" });
      expect(await page.evaluate(contentEdgeProblems, { boxSelector: ".card" })).toEqual([]);
      const mqText = await page.evaluate(() => (document.querySelector("[data-ci-budget-wait]") as HTMLElement).innerText);
      expect(mqText).toBe("Waiting for GitHub budget, next slot at 14:35 UTC.");
    } finally {
      await page.close();
    }
  });
});
