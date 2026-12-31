// BOS-5041: the Settings → Work outside tickets page in a real browser (Vite in-process, real app and styles.css)
// in playwright's chromium and WebKit, at laptop and phone width. Checks the layout and the live states: default
// (always on, no off, notes, warning beside Straight to me, changed-nothing and price-not-known figures), the
// in-row warning open, a failed save, no figures yet and the load error. Saves screenshots to BOSSMAN_SCRATCH.
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { WORK_KINDS, WORK_KIND_SWITCHES, workKindSpend, type WorkKind, type WorkKindSpend } from "@boss-man/shared";
import { API, launch, startVite, type Browser } from "./real-page";

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
if (!css.includes(".work-outside-row")) throw new Error("styles.css no longer styles .work-outside-row");

const scratch = process.env.BOSSMAN_SCRATCH;
const shotPath = (name: string) => {
  if (!scratch) return null;
  mkdirSync(scratch, { recursive: true });
  return path.join(scratch, `bos-5041-${name}.png`);
};

const kind = (k: WorkKind, position: string | null, extra: Record<string, unknown> = {}) => ({
  kind: k,
  label: WORK_KINDS[k].label,
  position,
  live: WORK_KIND_SWITCHES[k].live,
  ...extra,
});

const positions = [
  kind("chat", null),
  kind("colleagues", "wake"),
  kind("manager_cards", "ceo_first", { warning: "The CEO handled 3 cards in the last 14 days. With “Straight to me”, those would come to you instead.", ceoHandled14d: 3 }),
  kind("workflow_report", "daily"),
  kind("stuck_watch", "boss_only", { note: "Sam is the Scrum Master." }),
  kind("plan_at_risk", "ceo_replans", { note: "On for 2 of 5 milestones." }),
  kind("update_alerts", "ceo_first", { warning: "The CEO handled 1 card in the last 14 days. With “Straight to me”, it would come to you instead.", ceoHandled14d: 1 }),
  kind("security", "ceo_first", { warning: "The CEO handled 0 cards in the last 14 days.", ceoHandled14d: 0 }),
  kind("meaning_search", "words_only"),
  kind("second_opinion", "rules_only"),
  kind("wiki_upkeep", "after_work", { note: "No agent looks after the wiki, so nothing is filed whichever you choose." }),
];

const to = new Date();
const from = new Date(to.getTime() - 14 * 86_400_000);
const figures = workKindSpend({
  from: from.toISOString(),
  to: to.toISOString(),
  rows: [
    { what: "run", reason: "owner_chat", onTicket: false, source: "max", runs: 584, costMicros: 79_140_000, changedNothing: 22, changedRecorded: 41 },
    { what: "run", reason: "nudge", onTicket: false, source: "max", runs: 4, costMicros: 0, changedNothing: 0, changedRecorded: 4, unpricedRuns: 4 },
    { what: "run", reason: "decision", onTicket: false, source: "max", runs: 12, costMicros: 3_210_000, changedNothing: 1, changedRecorded: 12 },
    { what: "run", reason: "retro", onTicket: false, source: "max", runs: 5, costMicros: 1_200_000, changedNothing: 0, changedRecorded: 5 },
    { what: "run", reason: "watchdog", onTicket: false, source: "max", runs: 7, costMicros: 2_100_000, changedNothing: 2, changedRecorded: 7 },
    { what: "run", reason: "host warning", onTicket: false, source: "max", runs: 2, costMicros: 400_000, changedNothing: 0, changedRecorded: 2 },
    { what: "run", reason: "secret scan", onTicket: false, source: "max", runs: 3, costMicros: 600_000, changedNothing: 0, changedRecorded: 3 },
    { what: "run", reason: "milestone at risk", onTicket: false, source: "max", runs: 1, costMicros: 200_000, changedNothing: 0, changedRecorded: 1 },
    { what: "call", reason: "wiki_embeddings", onTicket: false, source: "router", runs: 1_210, costMicros: 840_000 },
  ],
  totals: { outsideTickets: [] },
  sourceNames: { max: "Claude Max", router: "OpenRouter" },
});
const noFigures = workKindSpend({ from: from.toISOString(), to: to.toISOString(), rows: [], totals: { outsideTickets: [] }, sourceNames: {} });

type Page = Awaited<ReturnType<Browser["newPage"]>>;

async function mockApi(page: Page, opts: { positions?: unknown; spend?: WorkKindSpend; failPut?: boolean; loadError?: boolean }) {
  await page.route("**/api/**", (route: any) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const reply = (status: number, body: unknown) =>
      route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) }).catch((e: unknown) => {
        if (!/has been closed|closed/i.test(String((e as Error)?.message ?? e))) throw e;
      });
    if (path === "/api/companies/c1/work-kind-positions") {
      if (req.method() === "PUT") {
        if (opts.failPut) {
          return reply(422, {
            error: "work_kind",
            message: "First fill in the provider address, the model and the API key under “Semantic search” on the Wiki page. Your own server may not need a key.",
          });
        }
        return reply(200, { kinds: opts.positions ?? positions });
      }
      if (opts.loadError) return reply(500, { error: "internal_error" });
      return reply(200, { kinds: opts.positions ?? positions });
    }
    if (path === "/api/companies/c1/work-kinds") return reply(200, opts.spend ?? figures);
    return reply(200, (API as Record<string, unknown>)[path] ?? {});
  });
}

const chrome = await launch();
const webkit = await launch({ engine: "webkit" });
const vite = chrome ? await startVite() : null;
afterAll(async () => {
  await chrome?.close();
  await webkit?.close();
  await vite?.close();
});

const devices = [
  { name: "laptop", width: 1280, height: 900, touch: false, ratio: 2 },
  { name: "phone-380", width: 380, height: 800, touch: true, ratio: 2 },
];

const open = async (browser: Browser, device: (typeof devices)[number], opts: Parameters<typeof mockApi>[1] = {}) => {
  const page = await browser.newPage({
    viewport: { width: device.width, height: device.height },
    deviceScaleFactor: device.ratio,
    hasTouch: device.touch,
    isMobile: device.touch,
  });
  await mockApi(page, opts);
  await page.goto(`${vite!.resolvedUrls.local[0]}#/settings/c1/work-outside`, { waitUntil: "domcontentloaded", timeout: 60_000 });
  return page;
};

const checkNoOverflow = async (page: Page, where: string) => {
  const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(over, `${where}: page scrolls sideways`).toBeLessThanOrEqual(1);
};

for (const [engine, browser] of [
  ["chrome", chrome],
  ["webkit", webkit],
] as const) {
  describe.skipIf(!browser || !vite)(`Settings → Work outside tickets layout in ${engine} (BOS-5041)`, () => {
    for (const device of devices) {
      it(`${device.name}: default, warning, save error, no figures and load error fit the page`, async () => {
        const page = await open(browser!, device, { failPut: true });
        try {
          await page.waitForSelector("[data-testid='work-outside-row-chat']", { timeout: 45_000 });
          expect(await page.locator("[data-testid^='work-outside-row-']").count()).toBe(11);
          expect(await page.locator("[data-testid='work-outside-row-chat'] [role='radio']").count()).toBe(0);
          expect(await page.locator("[data-testid='work-outside-row-chat']").innerText()).toContain("Always on");
          expect(await page.locator("[data-testid='work-outside-row-manager_cards']").innerText()).toContain("The CEO handled 3 cards in the last 14 days.");
          expect(await page.locator("[data-testid='work-outside-row-colleagues']").innerText()).toContain("No off: a message between agents is never dropped.");
          expect(await page.locator("[data-testid='work-outside-row-colleagues']").innerText()).toContain("cost not known (no price for the model)");
          expect(await page.locator("[data-testid='work-outside-row-chat'] [data-testid='work-outside-figures-chat']").innerText()).toBe(
            "Last 14 days: 584 runs · $79.14 · 22 of 41 recorded runs changed nothing",
          );
          expect(await page.locator("[data-testid='work-outside-row-meaning_search']").innerText()).toContain("1,210 calls · $0.84 · not an agent run");
          expect(await page.locator("[data-testid='work-outside-row-wiki_upkeep']").innerText()).toContain("No agent looks after the wiki, so nothing is filed whichever you choose.");
          expect(await page.locator("[data-testid='work-outside-row-wiki_upkeep'] .work-outside-kind-note.is-amber").count()).toBe(1);
          expect(await page.locator("[data-testid='work-outside-row-engagements']").count()).toBe(0);
          await checkNoOverflow(page, `${engine} ${device.name} default`);

          const layout = await page.evaluate(() => {
            const row = document.querySelector("[data-testid='work-outside-row-colleagues']") as HTMLElement;
            const boxes = [...row.querySelectorAll(".work-outside-option")].map((el) => el.getBoundingClientRect());
            const rowBox = row.getBoundingClientRect();
            const name = row.querySelector(".work-outside-name")!.getBoundingClientRect();
            const meta = row.querySelector(".work-outside-meta")!.getBoundingClientRect();
            return { boxes: boxes.map((b: DOMRect) => ({ x: b.x, y: b.y, width: b.width, height: b.height })), rowBox: { left: rowBox.left, right: rowBox.right }, name: { y: name.y, bottom: name.bottom, x: name.x }, meta: { y: meta.y, left: meta.left } };
          });
          expect(layout.boxes.every((b: { height: number }) => b.height >= 43.5), `${engine} ${device.name}: each option is 44 px tall`).toBe(true);
          if (device.width < 640) {
            expect(layout.boxes[1]!.y, "phone: options stack").toBeGreaterThanOrEqual(layout.boxes[0]!.y + layout.boxes[0]!.height - 1);
            expect(Math.round(layout.boxes[0]!.width), "phone: an option fills the card width").toBeGreaterThan(250);
            expect(layout.meta.y, "phone: figures are under the name").toBeGreaterThanOrEqual(layout.name.bottom - 1);
            const options = await page.locator("[data-testid='work-outside-row-colleagues'] .work-outside-options").boundingBox();
            expect(options!.x + options!.width, "phone: options stay inside the row").toBeLessThanOrEqual(layout.rowBox.right + 1);
          } else {
            expect(Math.abs(layout.boxes[0]!.y - layout.boxes[1]!.y), "laptop: options are in a row").toBeLessThan(2);
            expect(layout.meta.left, "laptop: figures sit right of the name").toBeGreaterThan(layout.name.x);
          }

          const defaultShot = shotPath(`${engine}-${device.name}-default`);
          if (defaultShot) await page.screenshot({ path: defaultShot, fullPage: true });

          const colleagues = page.locator("[data-testid='work-outside-row-colleagues']");
          await colleagues.scrollIntoViewIfNeeded();
          await colleagues.getByRole("radio", { name: /Pass on at their next run/ }).click();
          const dialog = colleagues.getByRole("alertdialog");
          await dialog.waitFor({ state: "visible", timeout: 10_000 });
          expect(await dialog.innerText()).toContain("Turn messages between agents down to “Pass on at their next run”?");
          expect(await dialog.innerText()).toContain("You lose:");
          expect(await dialog.innerText()).toContain("Boss Man still:");
          await page.waitForFunction(() => (document.activeElement?.textContent ?? "").trim() === "Keep as it is", undefined, { timeout: 10_000 });
          const focus = await page.evaluate(() => (document.activeElement?.textContent ?? "").trim());
          expect(focus, "warning: Keep as it is is focused").toBe("Keep as it is");
          const dialogBox = await dialog.boundingBox();
          const rowBoxNow = await colleagues.boundingBox();
          expect(dialogBox!.x, "warning: inside the row on the left").toBeGreaterThanOrEqual(rowBoxNow!.x - 1);
          expect(dialogBox!.x + dialogBox!.width, "warning: inside the row on the right").toBeLessThanOrEqual(rowBoxNow!.x + rowBoxNow!.width + 1);
          await checkNoOverflow(page, `${engine} ${device.name} warning`);
          const warningShot = shotPath(`${engine}-${device.name}-warning`);
          if (warningShot) await page.screenshot({ path: warningShot, fullPage: false });
          await dialog.getByRole("button", { name: "Keep as it is" }).click();
          expect(await colleagues.getByRole("alertdialog").count()).toBe(0);

          const meaning = page.locator("[data-testid='work-outside-row-meaning_search']");
          await meaning.scrollIntoViewIfNeeded();
          await meaning.getByRole("radio", { name: /^On/ }).click();
          const saveError = meaning.getByRole("alert");
          await saveError.waitFor({ state: "visible", timeout: 10_000 });
          expect(await saveError.innerText()).toBe(
            "Not saved: First fill in the provider address, the model and the API key under “Semantic search” on the Wiki page. Your own server may not need a key. Your setting is still Word search only.",
          );
          await checkNoOverflow(page, `${engine} ${device.name} save error`);
          const errorShot = shotPath(`${engine}-${device.name}-save-error`);
          if (errorShot) await page.screenshot({ path: errorShot, fullPage: false });
        } finally {
          await page.close();
        }

        const empty = await open(browser!, device, { spend: noFigures });
        try {
          await empty.waitForSelector("[data-testid='work-outside-row-chat']", { timeout: 45_000 });
          expect(await empty.locator("[data-testid='work-outside-figures-chat']").innerText()).toBe("Last 14 days: no runs yet");
          expect(await empty.locator("[data-testid='work-outside-figures-meaning_search']").innerText()).toBe("Last 14 days: no calls yet");
          await checkNoOverflow(empty, `${engine} ${device.name} no figures`);
          const shot = shotPath(`${engine}-${device.name}-no-figures`);
          if (shot) await empty.screenshot({ path: shot, fullPage: true });
        } finally {
          await empty.close();
        }

        const broken = await open(browser!, device, { loadError: true });
        try {
          const alert = broken.getByRole("alert");
          await alert.waitFor({ state: "visible", timeout: 45_000 });
          expect(await alert.innerText()).toBe("Couldn't load the switches and figures for work outside tickets. They will show when the server answers; reload the page to try now.");
          await checkNoOverflow(broken, `${engine} ${device.name} load error`);
          const shot = shotPath(`${engine}-${device.name}-load-error`);
          if (shot) await broken.screenshot({ path: shot, fullPage: false });
        } finally {
          await broken.close();
        }
      }, 120_000);
    }
  });
}
