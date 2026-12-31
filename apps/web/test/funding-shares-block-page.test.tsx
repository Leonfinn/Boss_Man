// @vitest-environment node
// BOS-4677 (DR-099 question 7, design BOS-4672): the real Settings → Funding page in Chromium, with the Shares between
// companies block for every state, at the owner's screens and a 380 px phone. It clicks and types the real controls and
// with BOSSMAN_SCRATCH set saves screenshots. Skipped, not failed, where no browser or Vite is installed.
import { mkdirSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { API, launch, startVite, stubApi, type Page } from "./real-page";

const HOUR = 3_600_000;
const iso = (h: number) => new Date(Date.now() + h * HOUR).toISOString();
const tokens = (output: number) => ({ input: 11_000, output, cacheRead: 3_800_000, cacheWrite: 205_000, total: 11_000 + output + 3_800_000 + 205_000 });
const source = { id: "f1", name: "Claude Max", kind: "subscription", provider: "anthropic", monthlyGrantMicros: null, cycleAnchor: null, quotaHoldAt: 0.95, quotaOverage: "pause", quotaDisabledWindows: [] as string[] };

type SharesView = { lending: boolean; total: number; shares: Array<{ companyId: string; name: string; percent: number }>; noShare: Array<{ companyId: string; name: string }> };
const sharesDefault = (over: Partial<SharesView> = {}): SharesView => ({
  lending: true,
  total: 90,
  shares: [
    { companyId: "a", name: "Acme", percent: 50 },
    { companyId: "b", name: "Birch", percent: 30 },
    { companyId: "c", name: "Cedar", percent: 10 },
  ],
  noShare: [
    { companyId: "d", name: "Dune" },
    { companyId: "e", name: "Elm" },
  ],
  ...over,
});
const noShares = () => sharesDefault({ total: 0, shares: [], noShare: ["Acme", "Birch", "Cedar", "Dune", "Elm"].map((name, i) => ({ companyId: "abcde"[i]!, name })) });

type Week = {
  window: string;
  state: "read" | "estimated" | "reset";
  readAt: string;
  resetsAt: string | null;
  total: number;
  parts: Array<{ companyId: string | null; name: string; share: number }>;
  outside: number;
  learning: boolean;
  steps: Array<{ weekLeft: number; used: Record<string, number>; outside: number }>;
  weekLeft: number;
  weekEndsAt: string;
};
const week = (over: Partial<Week> = {}): Week => ({
  window: "seven_day",
  state: "read",
  readAt: iso(-0.1),
  resetsAt: iso(48),
  total: 750,
  parts: [
    { companyId: "a", name: "Acme", share: 600 },
    { companyId: "b", name: "Birch", share: 90 },
    { companyId: "c", name: "Cedar", share: 40 },
    { companyId: "d", name: "Dune", share: 20 },
  ],
  outside: 0,
  learning: false,
  steps: [{ weekLeft: 0.5, used: { a: 60, b: 9, c: 4, d: 2 }, outside: 0 }],
  weekLeft: 0.2,
  weekEndsAt: iso(48),
  ...over,
});

const fixture = (shares: SharesView, weeklyShares: Week[], sourceOver: Partial<typeof source> = {}): Record<string, unknown> => ({
  ...API,
  "/api/funding-sources": [{ ...source, ...sourceOver }],
  "/api/funding-sources/f1/shares": shares,
  "/api/funding-sources/f1/status": {
    source: { ...source, ...sourceOver },
    credit: null,
    quota: [{ window: "seven_day", utilization: 0.75, resetsAt: iso(48), status: null, overageInUse: false, observedAt: iso(-0.1) }],
    windowsSeen: ["seven_day"],
    forecasts: {},
    daily: [{ day: new Date().toISOString().slice(0, 10), runs: 412, tokens: tokens(17_300), inputTokens: 11_000, outputTokens: 17_300, costMicros: 0 }],
    byCompany: [],
    weeklyShares,
    shares,
    weeks: [],
    totalSpentMicros: 0,
    coverage: "boss_man_runs_only",
  },
  "/api/budgets": [],
  "/api/secrets": [],
  "/api/projects/p1/spend": { tokens: null, monthMicros: 0, totalMicros: 0, ticketCostCapMicros: null, monthlyCapMicros: null, monthStart: new Date().toISOString(), plan: [], topTickets: [] },
});

const browser = await launch();
// Loopback only: these pages need no secure context, and the test server must not expose checkout files on the network.
const vite = browser ? await startVite() : null;
const base = vite?.resolvedUrls.local[0] ?? "";
const can = !!(browser && vite);
afterAll(async () => {
  await browser?.close();
  await vite?.close();
});

const devices = [
  { name: "brave-1667", width: 1667, height: 1000, touch: true },
  { name: "foldable-724", width: 724, height: 1200, touch: true },
  { name: "phone-380", width: 380, height: 900, touch: true },
];

const states: Array<{ name: string; shares: SharesView; weekly: Week[]; sourceOver?: Partial<typeof source>; act?: (page: Page) => Promise<void> }> = [
  { name: "1-none-set", shares: noShares(), weekly: [week()] },
  {
    name: "2-editing",
    shares: sharesDefault(),
    weekly: [week()],
    act: async (page) => {
      await page.getByRole("button", { name: "Change shares" }).click();
      await page.locator(".share-input").first().waitFor();
    },
  },
  {
    name: "5-over-100",
    shares: sharesDefault(),
    weekly: [week()],
    act: async (page) => {
      await page.getByRole("button", { name: "Change shares" }).click();
      await page.getByLabel("Acme", { exact: true }).fill("60");
      await page.getByLabel("Birch", { exact: true }).fill("40");
      await page.locator("[data-testid='funding-shares'] [role='alert']").waitFor();
    },
  },
  {
    name: "2-already-over",
    shares: sharesDefault({ lending: false }),
    weekly: [week()],
    act: async (page) => {
      await page.getByRole("button", { name: "Change shares" }).click();
      await page.getByLabel("Acme", { exact: true }).fill("10");
      await page.getByText(/Acme already used more than its new share this week/).waitFor();
    },
  },
  { name: "3-in-use-lending-on", shares: sharesDefault(), weekly: [week({ outside: 42 })] },
  { name: "4-in-use-lending-off", shares: sharesDefault({ lending: false }), weekly: [week()] },
  {
    name: "4b-no-share-held-lending-off",
    shares: sharesDefault({ lending: false }),
    weekly: [week({ steps: [{ weekLeft: 0, used: { a: 40, b: 25, c: 9, d: 20 }, outside: 0 }], weekLeft: 0 })],
  },
  {
    name: "4c-no-share-at-100-held-lending-off",
    shares: sharesDefault({
      lending: false,
      total: 100,
      shares: [
        { companyId: "a", name: "Acme", percent: 50 },
        { companyId: "b", name: "Birch", percent: 30 },
        { companyId: "c", name: "Cedar", percent: 20 },
      ],
      noShare: [{ companyId: "d", name: "Dune" }],
    }),
    weekly: [week({ steps: [{ weekLeft: 0, used: { a: 45, b: 26, c: 21, d: 2.5 }, outside: 0 }], weekLeft: 0 })],
  },
  {
    name: "4d-zero-share-held-lending-off",
    shares: sharesDefault({
      lending: false,
      total: 90,
      shares: [
        { companyId: "a", name: "Acme", percent: 0 },
        { companyId: "b", name: "Birch", percent: 50 },
        { companyId: "c", name: "Cedar", percent: 40 },
      ],
      noShare: [],
    }),
    weekly: [week({ steps: [{ weekLeft: 0, used: { a: 2, b: 30, c: 20 }, outside: 0 }], weekLeft: 0 })],
  },
  { name: "6-no-recent-reading", shares: sharesDefault(), weekly: [week({ state: "estimated", readAt: iso(-2) })] },
  {
    name: "7-one-company-saved-share",
    shares: sharesDefault({ total: 30, shares: [{ companyId: "a", name: "Acme", percent: 30 }], noShare: [] }),
    weekly: [week({ total: 300, parts: [{ companyId: "a", name: "Acme", share: 300 }], steps: [{ weekLeft: 0.5, used: { a: 30 }, outside: 0 }], weekLeft: 0.2 })],
  },
];

describe.skipIf(!can)("Settings → Funding: Shares between companies (BOS-4677, real page)", () => {
  for (const d of devices) {
    for (const st of states) {
      it(`${d.name}: ${st.name} renders the block inside its card and page`, async () => {
        const page = (await browser!.newPage({ viewport: { width: d.width, height: d.height }, deviceScaleFactor: 1, hasTouch: d.touch, isMobile: d.touch })) as Page;
        try {
          const errors: string[] = [];
          page.on("pageerror", (e: Error) => errors.push(e.message));
          await stubApi(page, fixture(st.shares, st.weekly, st.sourceOver));
          await page.goto(`${base}#settings/c1/funding`, { waitUntil: "networkidle" });
          await page.waitForSelector("[data-testid='funding-shares']", { timeout: 10_000 }).catch(async (e: Error) => {
            throw new Error(`${e.message}; body=${(await page.innerText("body")).slice(0, 400)}; errors=${errors.join("; ")}`);
          });
          if (st.act) await st.act(page);
          await page.evaluate(() => document.fonts?.ready);
          const got = await page.evaluate(() => {
            const block = document.querySelector("[data-testid='funding-shares']") as HTMLElement;
            const card = block?.closest(".source-card") as HTMLElement | null;
            const rect = (el: Element) => {
              const r = el.getBoundingClientRect();
              return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
            };
            return {
              pageOverflow: document.documentElement.scrollWidth - innerWidth,
              cardOverflow: card ? card.scrollWidth - card.clientWidth : -1,
              blockOverflow: block ? block.scrollWidth - block.clientWidth : -1,
              blockBox: block ? rect(block) : null,
              cardBox: card ? rect(card) : null,
              controls: [...document.querySelectorAll("[data-testid='funding-shares'] button, [data-testid='funding-shares'] input.share-input, [data-testid='funding-shares'] .share-option")].map((el) => ({ ...rect(el), what: `${el.tagName}.${(el as HTMLElement).className}` })),
              rows: [...document.querySelectorAll("[data-testid='funding-shares'] .share-row")].map(rect),
            };
          });
          const where = `${st.name} at ${d.name}`;
          expect(got.blockBox, where).not.toBeNull();
          expect(got.pageOverflow, where).toBeLessThanOrEqual(1);
          expect(got.cardOverflow, where).toBeLessThanOrEqual(1);
          expect(got.blockOverflow, where).toBeLessThanOrEqual(1);
          expect(got.blockBox!.left, where).toBeGreaterThanOrEqual(got.cardBox!.left - 1);
          expect(got.blockBox!.right, where).toBeLessThanOrEqual(got.cardBox!.right + 1);
          for (const c of got.controls) expect(c.height, `${where}: ${c.what}`).toBeGreaterThanOrEqual(43.5);
          for (const r of got.rows) {
            expect(r.left, where).toBeGreaterThanOrEqual(got.blockBox!.left - 1);
            expect(r.right, where).toBeLessThanOrEqual(got.blockBox!.right + 1);
          }
          if (process.env.BOSSMAN_SCRATCH) {
            mkdirSync(process.env.BOSSMAN_SCRATCH, { recursive: true });
            await page.screenshot({ path: path.join(process.env.BOSSMAN_SCRATCH, `real-shares-${st.name}-${d.name}.png`), fullPage: true });
          }
        } finally {
          await page.close();
        }
      }, 60_000);
    }
  }

  it("an agent named as not covered opens from its link, in its own company, and the company list still switches (BOS-4727)", async () => {
    const page = (await browser!.newPage({ viewport: { width: 1550, height: 1000 }, deviceScaleFactor: 1 })) as Page;
    try {
      const errors: string[] = [];
      page.on("pageerror", (e: Error) => errors.push(e.message));
      const [boss] = API["/api/companies"] as Array<{ agents: Array<Record<string, unknown>> } & Record<string, unknown>>;
      const ada = { ...boss!.agents[0]!, id: "x1", name: "Ada", companyId: "c2", role: "worker", agentKind: "claude", title: null, template: null, instructions: null, thinking: null, funding: null, fundingKind: null, retiredAt: null, current: null, openTickets: 0, pa: null, month: { costMicros: 0, runs: 0, tokens: 0 } };
      const map = fixture(sharesDefault(), [week()]);
      const status = map["/api/funding-sources/f1/status"] as Record<string, unknown>;
      await stubApi(page, {
        ...map,
        "/api/companies": [boss, { ...boss, id: "c2", name: "Acme", ticketPrefix: "ACM", agents: [ada] }],
        "/api/companies/c1/agents": [],
        "/api/companies/c1/models": { runner: {}, api: [] },
        "/api/companies/c2/models": { runner: {}, api: [] },
        "/api/agents/x1/record": { finished: 0, runs: 0, failedRuns: 0 },
        "/api/projects/p1/board": { ...(API["/api/projects/p1/board"] as object) },
        "/api/companies/c2/agents": [ada],
        "/api/companies/c2/funding-sources": [source],
        "/api/funding-sources/f1/status": { ...status, outside: [{ companyId: "c2", name: "Acme", canChoose: true, agents: [{ id: "x1", name: "Ada" }] }] },
        "/api/agents/x1/history": [
          { c: { id: "h2", field: "funding_linked", before: "f1", after: null, createdAt: iso(-1), undoneAt: null }, by: null },
          { c: { id: "h1", field: "funding_linked", before: null, after: "f1", createdAt: iso(-2), undoneAt: null }, by: null },
        ],
        "/api/agent-templates": { templates: [] },
      });
      await page.goto(`${base}#settings/c1/funding`, { waitUntil: "networkidle" });
      await page.getByTestId("shares-not-covered").getByRole("link", { name: "Ada" }).click();
      const panel = page.locator("#agent-panel-x1");
      await panel.waitFor({ timeout: 15_000 }).catch(async (e: Error) => {
        throw new Error(`${e.message}; at ${page.url()}; body=${(await page.innerText("main")).slice(0, 400)}; errors=${errors.join("; ")}`);
      });
      // The panel can open before either the company's accounts or Ada's history arrives.
      await expect.poll(() => panel.locator("#funding-x1").innerText(), { timeout: 15_000 }).toBe("Claude Max");
      await panel.getByRole("button", { name: "Save", exact: true }).waitFor();
      expect(await panel.getByRole("button", { name: "Save", exact: true }).isEnabled()).toBe(true);
      const history = panel.locator("ol.history > li");
      await history.nth(1).waitFor({ timeout: 15_000 });
      const [off, on] = await history.allInnerTexts();
      expect(on).toContain("Paid from by Boss Man");
      expect(on).toContain("none → Claude Max");
      expect(on).toContain("This agent's work already ran on this plan's login, so Boss Man chose the plan for it. Shares now count and hold its work.");
      expect(off).toContain("Claude Max → none");
      expect(off).toContain("Boss Man can no longer be sure this agent runs on this plan's login, so it took the plan off. Shares no longer count or hold its work. To put it back, choose the plan under Paid from and press Save.");
      if (process.env.BOSSMAN_SCRATCH) await panel.locator("ol.history").screenshot({ path: path.join(process.env.BOSSMAN_SCRATCH, "history-4727.png") });
      // The address names Ada, so switching company has to leave it, or the page would stay on Acme.
      await page.locator(".switcher-button").click();
      await page.locator("#company-menu").getByRole("button", { name: /Boss Man Co/ }).click();
      await page.waitForFunction(() => location.hash.replace("#/", "#") === "#agents");
      await page.locator(".switcher-button", { hasText: "Boss Man Co" }).waitFor();
    } finally {
      await page.close();
    }
  }, 60_000);

  it("phone 380: Set shares, type percentages, Save shares, and focus returns to Change shares", async () => {
    const page = (await browser!.newPage({ viewport: { width: 380, height: 900 }, deviceScaleFactor: 1, hasTouch: true, isMobile: true })) as Page;
    try {
      const after = sharesDefault({ total: 100, shares: [{ companyId: "a", name: "Acme", percent: 60 }, { companyId: "b", name: "Birch", percent: 40 }], noShare: [{ companyId: "c", name: "Cedar" }, { companyId: "d", name: "Dune" }, { companyId: "e", name: "Elm" }] });
      let savedBody: unknown = null;
      let currentShares = noShares();
      await stubApi(page, fixture(noShares(), [week()]));
      // After a save the page reloads status; answer with the shares that save stored.
      await page.route("**/api/funding-sources/f1/status", (route: any) => {
        const body = fixture(currentShares, [week()])["/api/funding-sources/f1/status"];
        return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
      });
      await page.route("**/api/funding-sources/f1/shares", async (route: any) => {
        if (route.request().method() === "PUT") {
          savedBody = JSON.parse(route.request().postData() ?? "{}");
          currentShares = after;
          return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(after) });
        }
        return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(currentShares) });
      });
      await page.goto(`${base}#settings/c1/funding`, { waitUntil: "networkidle" });
      await page.waitForSelector("[data-testid='funding-shares']", { timeout: 15_000 });
      await page.getByRole("button", { name: "Set shares" }).click();
      await page.getByLabel("Acme", { exact: true }).fill("60");
      await page.getByLabel("Birch", { exact: true }).fill("40");
      await page.getByText("Shares add up to 100%. Companies with no share can only borrow.").waitFor();
      await page.getByRole("button", { name: "Save shares" }).click();
      await page.getByRole("button", { name: "Change shares" }).waitFor();
      await page.waitForFunction(() => document.activeElement?.textContent?.trim() === "Change shares", undefined, { timeout: 15_000 });
      expect(savedBody).toEqual({ shares: [{ companyId: "a", percent: 60 }, { companyId: "b", percent: 40 }], lending: true });
      await page.getByText("Share 60%").waitFor();
      const text = await page.locator("[data-testid='funding-shares']").innerText();
      expect(text).toContain("Acme");
      expect(text).toContain("Share 60%");
      if (process.env.BOSSMAN_SCRATCH) {
        mkdirSync(process.env.BOSSMAN_SCRATCH, { recursive: true });
        await page.screenshot({ path: path.join(process.env.BOSSMAN_SCRATCH, `real-shares-save-flow-phone-380.png`), fullPage: true });
      }
    } finally {
      await page.close();
    }
  }, 60_000);
});
