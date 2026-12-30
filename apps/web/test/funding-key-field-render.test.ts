// BOS-4729: the Settings → Funding source form warns before saving that an edited source's current key belongs to
// the old provider and will be taken off, and the account-key field lines up with the other fields at the owner's
// 1550 px laptop width and still fits at 390 px. Renders the real page in Chrome and WebKit, with screenshots.
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { API, launch, startVite, stubApi } from "./real-page";

// Playwright drives Chromium and WebKit (Safari's engine) over the real page and its real stylesheet.
const styles = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const scratch = process.env.BOSSMAN_SCRATCH;
const shotPath = async (name: string) => (scratch ? path.join(scratch, `bos-4729-funding-key-${name}.png`) : null);

const source = { id: "s-ollama", name: "Ollama Cloud", kind: "api_payg", provider: "ollama", monthlyGrantMicros: null, secretId: "sec-1" };
const secrets = [
  { id: "sec-1", name: "Ollama key A", kind: "generic" },
  { id: "sec-2", name: "OpenRouter key B", kind: "generic" },
];
const status = {
  source,
  credit: null,
  quota: [],
  windowsSeen: [],
  forecasts: {},
  providerQuota: null,
  providerUsage: null,
  providerAccount: null,
  daily: [],
  timeZone: "UTC",
  notRecorded: { runs: 0, tokens: { total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
  byCompany: [],
  whoUsedIt: { days: 7, totalTokens: { total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, totalMicros: 0, agents: [], projects: [] },
  weeks: [],
  totalSpentMicros: 0,
  coverage: "boss_man_runs_only",
  unpricedRuns: { runs: 0, models: [], tokens: 0 },
};
const api = {
  ...API,
  "/api/companies/c1/projects": [],
  "/api/funding-sources": [source],
  "/api/funding-sources/s-ollama/status": status,
  "/api/secrets": secrets,
  "/api/budgets": [],
  "/api/health": { role: "leader", version: "1.2.0", commit: "aaaaaaaaaaaa", colour: null, startedAt: new Date(Date.now() - 3_600_000).toISOString() },
  "/api/bluegreen": { enabled: false },
  "/api/self-deploy": { enabled: false },
  "/api/kill-switch": { paused: false },
  "/api/runner-report": { live: [], update: null },
  "/api/release-watch": { active: false },
};

const chrome = await launch();
const webkit = await launch({ engine: "webkit" });
const vite = chrome ? await startVite() : null;
afterAll(async () => {
  await chrome?.close();
  await webkit?.close();
  await vite?.close();
});

const devices = [
  { name: "laptop-1550", viewport: { width: 1550, height: 1000 }, deviceScaleFactor: 2, touch: false },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, touch: true },
];

type FieldMeasure = { id: string; fieldTop: number; labelTop: number; controlTop: number; labelInside: boolean; controlInside: boolean; helpInside: boolean };
type FormMeasure = {
  fields: FieldMeasure[];
  warningText: string;
  warningInside: boolean;
  formOverflow: number;
  pageOverflow: number;
};

const gather = (): FormMeasure | null => {
  const key = document.getElementById("fs-provider-key") as HTMLElement | null;
  const form = key?.closest("form") as HTMLElement | null;
  if (!key || !form) return null;
  const formBox = form.getBoundingClientRect();
  const ids = ["fs-name", "fs-kind", "fs-provider", "fs-provider-key"];
  const fields: FieldMeasure[] = ids.map((id) => {
    const control = document.getElementById(id) as HTMLElement;
    const field = control.closest(".field") as HTMLElement;
    const label = field.querySelector("label") as HTMLElement;
    const help = field.querySelector("small") as HTMLElement | null;
    const box = field.getBoundingClientRect();
    const controlBox = control.getBoundingClientRect();
    const labelBox = label.getBoundingClientRect();
    const inside = (r: DOMRect) => r.left >= box.left - 0.5 && r.right <= box.right + 0.5 && r.left >= formBox.left - 0.5 && r.right <= formBox.right + 0.5;
    return {
      id,
      fieldTop: box.top,
      labelTop: labelBox.top,
      controlTop: controlBox.top,
      labelInside: inside(labelBox),
      controlInside: inside(controlBox),
      helpInside: help ? inside(help.getBoundingClientRect()) : true,
    };
  });
  const warning = document.querySelector('[data-testid="funding-key-removed-warning"]') as HTMLElement | null;
  const warningBox = warning?.getBoundingClientRect();
  return {
    fields,
    warningText: warning?.innerText ?? "",
    warningInside: !!warningBox && warningBox.left >= formBox.left - 0.5 && warningBox.right <= formBox.right + 0.5 && warningBox.width > 0 && warningBox.height > 0,
    formOverflow: form.scrollWidth - form.clientWidth,
    pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
};

for (const { name: engine, browser: b } of [{ name: "chrome", browser: chrome }, { name: "webkit", browser: webkit }]) {
  describe.skipIf(!b || !vite)(`Funding source form warns and aligns the key field in ${engine} (BOS-4729)`, () => {
    it("is styled by the real stylesheet, so the page screenshots reflect what a person sees", () => {
      expect(styles).toMatch(/\.field\s*\{/);
    });
    for (const d of devices) {
      it(`${d.name}: the key field lines up at laptop width and fits at phone width, and the provider warning shows before saving`, async () => {
        const page = await b!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.touch, isMobile: d.touch });
        try {
          await stubApi(page, api);
          await page.goto(`${vite!.resolvedUrls.local[0]}#/settings/c1/funding`, { waitUntil: "domcontentloaded", timeout: 60_000 });
          await page.getByRole("button", { name: "Edit Ollama Cloud" }).click({ timeout: 45_000 });
          await page.waitForSelector("#fs-provider-key", { timeout: 15_000 });

          const before = (await page.evaluate(gather)) as FormMeasure | null;
          expect(before).toBeTruthy();
          expect(before!.formOverflow, "the form doesn't scroll sideways").toBeLessThanOrEqual(1);
          expect(before!.pageOverflow, "the page doesn't scroll sideways").toBeLessThanOrEqual(1);
          for (const f of before!.fields) {
            expect(f.labelInside, `${f.id} label inside its field and the form`).toBe(true);
            expect(f.controlInside, `${f.id} control inside its field and the form`).toBe(true);
            expect(f.helpInside, `${f.id} help inside its field and the form`).toBe(true);
          }
          if (d.name === "laptop-1550") {
            const labelTops = before!.fields.map((f) => f.labelTop);
            const controlTops = before!.fields.map((f) => f.controlTop);
            const fieldTops = before!.fields.map((f) => f.fieldTop);
            expect(Math.max(...labelTops) - Math.min(...labelTops), "labels line up").toBeLessThanOrEqual(1.5);
            expect(Math.max(...controlTops) - Math.min(...controlTops), "controls line up").toBeLessThanOrEqual(1.5);
            expect(Math.max(...fieldTops) - Math.min(...fieldTops), "fields start on one row").toBeLessThanOrEqual(1.5);
          }
          await page.locator("form").scrollIntoViewIfNeeded();
          const formShot = await shotPath(`${engine}-${d.name}-form`);
          if (formShot) await page.screenshot({ path: formShot });

          // Changing the provider tells the owner before saving that the current key belongs to the old provider.
          await page.getByLabel("Provider", { exact: true }).selectOption("openrouter");
          await page.waitForSelector('[data-testid="funding-key-removed-warning"]', { timeout: 10_000 });
          const after = (await page.evaluate(gather)) as FormMeasure | null;
          expect(after).toBeTruthy();
          expect(after!.warningText).toContain("The current key belongs to Ollama and will be taken off when you save.");
          expect(after!.warningText).toContain("Choose a key for OpenRouter");
          expect(after!.warningInside, "the warning stays inside the form").toBe(true);
          expect(after!.formOverflow).toBeLessThanOrEqual(1);
          expect(after!.pageOverflow).toBeLessThanOrEqual(1);
          if (d.name === "laptop-1550") {
            const labelTops = after!.fields.map((f) => f.labelTop);
            expect(Math.max(...labelTops) - Math.min(...labelTops), "labels still line up after the provider changes").toBeLessThanOrEqual(1.5);
          }
          await page.locator('[data-testid="funding-key-removed-warning"]').scrollIntoViewIfNeeded();
          const warnShot = await shotPath(`${engine}-${d.name}-warning`);
          if (warnShot) await page.screenshot({ path: warnShot });
        } finally {
          await page.close();
        }
      }, 90_000);
    }
  });
}
