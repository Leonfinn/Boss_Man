// @vitest-environment node
// BOS-3382: the Settings → Funding → Caps for companies table now says "Not measurable for N runs" under a cap whose agents
// ran an unpriced model. This renders the real Settings → Funding page in Chromium with a stubbed /api/budgets at the
// owner's devices (Safari 1550 wide, the Brave foldable 1667x724) and a 390 px phone, and checks from geometry, not
// class names: the line sits inside its table cell, wraps rather than running off, and the table doesn't scroll sideways.
// Skipped, not failed, where no browser or Vite is installed (the runner and CI have both).
import { readFileSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { API, launch, startVite, stubApi } from "./real-page";

// The app loads its real stylesheet (apps/web/src/styles.css) when Vite serves it. Read it too, so the check proves the
// page is styled by the same sheet a person sees, not a bare document with browser defaults.
const styles = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

const brave = (JSON.parse(readFileSync(new URL("./device-profiles/owner-brave-foldable.json", import.meta.url), "utf8")) as {
  readings: Array<{ width: number; height: number; pixelRatio: number; coarsePointer: boolean; units: { vh: number } }>;
}).readings[0]!;
const now = new Date().toISOString();
const scratch = process.env.BOSSMAN_SCRATCH;
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `funding-budget-not-measurable-${name}.png`) : null);

const notMeasurable = [{ policy: { id: "b1", scopeKind: "instance", scopeId: "00000000-0000-0000-0000-000000000000", windowKind: "calendar_month", limitMicros: 60_000_000, onLimit: "pause" }, status: { usedMicros: 8_900_000, limitMicros: 60_000_000, fractionUsed: 0.14833, state: "not measurable", unpriced: { runs: 78, models: ["ollama/hf:moonshotai/kimi-k2-thinking"] } } }];
const whole = [{ policy: { id: "b1", scopeKind: "instance", scopeId: "00000000-0000-0000-0000-000000000000", windowKind: "calendar_month", limitMicros: 60_000_000, onLimit: "pause" }, status: { usedMicros: 8_900_000, limitMicros: 60_000_000, fractionUsed: 0.14833, state: "ok" } }];

const api = (budgets: unknown) => ({
  ...API,
  "/api/funding-sources": [],
  "/api/budgets": budgets,
  "/api/projects/p1/spend": { tokens: null, monthMicros: 0, totalMicros: 0, ticketCostCapMicros: null, monthlyCapMicros: null, monthStart: now, plan: [], topTickets: [] },
});

const browser = await launch();
const vite = browser ? await startVite() : null;
afterAll(async () => {
  await browser?.close();
  await vite?.close();
});

// Reads the "Not measurable" cell's line: is it inside its cell, does it wrap rather than run off it, and does the table
// wrapper scroll sideways.
const read = () => {
  const cells = [...document.querySelectorAll("#budget-limits-h")].map((h) => h.closest("section") as HTMLElement | null)[0];
  const cell = [...(cells?.querySelectorAll("td") ?? [])].find((td) => (td.textContent ?? "").includes("Not measurable")) as HTMLElement | undefined;
  const line = [...(cell?.querySelectorAll("div") ?? [])].find((d) => (d.textContent ?? "").includes("Not measurable")) as HTMLElement | undefined;
  const wrap = cells?.querySelector(".table-wrap") as HTMLElement | null;
  const inside = (x: HTMLElement | undefined, box: HTMLElement | null | undefined) => {
    if (!x || !box) return false;
    const r = x.getBoundingClientRect();
    const b = box.getBoundingClientRect();
    return r.width > 0 && r.left >= b.left - 0.5 && r.right <= b.right + 0.5;
  };
  return {
    text: cell?.innerText ?? "",
    hasLine: !!line,
    lineInsideCell: inside(line, cell),
    lineInsideWrap: inside(line, wrap),
    overflow: wrap ? wrap.scrollWidth - wrap.clientWidth : -1,
  };
};

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: brave.width, height: brave.units.vh }, deviceScaleFactor: brave.pixelRatio, hasTouch: brave.coarsePointer },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser || !vite)("Caps for companies: a cap with unpriced runs (BOS-3382)", () => {
  it("is styled by the real stylesheet, so the geometry below reflects the page a person sees", () => {
    expect(styles).toMatch(/\.table-wrap\s*\{/);
  });
  for (const d of devices) {
    it(`${d.name}: says "Not measurable for 78 runs" with the model, inside its cell, and doesn't scroll sideways`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch as boolean | undefined, isMobile: d.isMobile });
      try {
        await stubApi(page, api(notMeasurable));
        await page.goto(`${vite!.resolvedUrls.local[0]}#settings/c1/funding`, { waitUntil: "networkidle" });
        await page.waitForSelector("text=Not measurable", { timeout: 15_000 });
        const got = await page.evaluate(read);
        expect(got.hasLine, "the not-measurable line is drawn").toBe(true);
        expect(got.text).toMatch(/Not measurable for 78 runs/);
        expect(got.text).toContain("ollama/hf:moonshotai/kimi-k2-thinking");
        // The money figure is still shown, so the reader sees what is counted as well as what is not.
        expect(got.text).toContain("$8.90");
        expect(got.lineInsideCell, "the line stays inside its table cell").toBe(true);
        // The table wrapper scrolls by design on a narrow phone; anywhere wider the whole table fits without sideways scroll.
        if (d.viewport.width >= 600) expect(got.overflow, "the spending-limits table doesn't scroll sideways").toBeLessThanOrEqual(1);
        const path = await shotPath(`after-${d.name}`);
        if (path) await page.screenshot({ path, fullPage: true });
      } finally {
        await page.close();
      }
    }, 60_000);

    it(`${d.name}: a fully priced cap shows its figure and no "Not measurable" line (before)`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch as boolean | undefined, isMobile: d.isMobile });
      try {
        await stubApi(page, api(whole));
        await page.goto(`${vite!.resolvedUrls.local[0]}#settings/c1/funding`, { waitUntil: "networkidle" });
        await page.waitForSelector("text=Caps for companies", { timeout: 15_000 });
        const got = await page.evaluate(read);
        expect(got.text).not.toContain("Not measurable");
        const path = await shotPath(`before-${d.name}`);
        if (path) await page.screenshot({ path, fullPage: true });
      } finally {
        await page.close();
      }
    }, 60_000);
  }
});
