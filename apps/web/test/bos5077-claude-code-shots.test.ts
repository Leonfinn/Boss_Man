// BOS-5077: real-page proof shots at 1440 and 390 px of the setup step and task page, missing Claude Code (with the
// specific reason and Try again) and installed (the task is about to start). Assertions always run; screenshots are
// written only when BOSSMAN_SCRATCH is set. Skipped, not failed, where no browser or Vite is installed.
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { API, launch, startVite, stubApi } from "./real-page";

const browser = await launch();
const server = browser ? await startVite() : null;
const can = !!(browser && server);
afterAll(async () => {
  await browser?.close();
  await server?.close();
});
const out = process.env.BOSSMAN_SCRATCH;

const raw = JSON.parse(readFileSync(new URL("../../../scripts/fixtures/wait-chain-held.json", import.meta.url), "utf8")) as Record<string, any>;
const soon = new Date(Date.now() + 5 * 60_000).toISOString();
const company = {
  id: "c1",
  name: "App Co",
  mission: "Ship the first task",
  paused: false,
  ticketPrefix: "APP",
  agents: [{ id: "ceo1", name: "CEO", role: "ceo", status: "idle", agentKind: "claude", model: "claude-sonnet-4-5", fundingSourceId: "f1", companyId: "c1", paused: false, starred: false, duty: null }],
};
const project = { id: "p1", companyId: "c1", name: "Site", repoUrl: null, defaultBranch: "main", verifyCommand: null, deepVerifyCommand: null, landing: "merge", gitHost: null, gitApiBase: null, starred: false, ticketCostCapMicros: null, monthlyCapMicros: null, archivedAt: null };
const setupBlock = (holds: unknown[]) => ({ items: [], noFunding: [], blockedNames: [], ceoBlocked: false, someCanStart: holds.length === 0, holds, companyId: "c1", companyName: "App Co" });
const claudeWait = { code: "claude_code", agentId: "ceo1", agentName: "CEO", companyName: "App Co", kind: "network", attempt: 2, nextTryAt: soon, installing: false, otherPrograms: false };

const setupFixture = (holds: unknown[]) => ({
  ...API,
  "/api/setup-progress": { dismissed: false, step: 7, companyId: "c1" },
  "/api/companies": [company],
  "/api/companies/c1/projects": [project],
  "/api/companies/c1/setup-checklist": [],
  "/api/companies/c1/start-block": setupBlock(holds),
  "/api/companies/c1/funding-sources": [{ id: "f1", name: "Claude Max", provider: "anthropic", kind: "subscription", usable: true }],
});

const ticketFixture = (startHold: unknown | null) => ({
  ...API,
  ...raw,
  "/api/companies": [company],
  "/api/tickets/t1": {
    ...raw["/api/tickets/t1"],
    title: "Draft a one-page proposal template for new clients",
    systemState: "backlog",
    outcome: null,
    reviewStage: null,
    hold: null,
    assignee: "CEO",
    assigneeAgentId: "ceo1",
    startHold,
    body: "Write a short proposal template we can reuse with new clients.",
    lastActivityAt: new Date().toISOString(),
  },
  "/api/tickets/t1/links": { waitsOn: [], blocks: [], chain: { chainEnds: true, links: [] } },
  "/api/tickets/t1/reviews": [],
  "/api/tickets/t1/messages": { items: [], hasMore: false, live: null },
  "/api/tickets/t1/runs": [],
  "/api/companies/c1/start-block": setupBlock(startHold ? [startHold] : []),
});

const devices = [
  { name: "1440", width: 1440, height: 1000 },
  { name: "390", width: 390, height: 844 },
] as const;

const screens = [
  {
    name: "setup-missing",
    hash: "#setup",
    fixture: setupFixture([{ ...claudeWait, variant: "gaveUp", attempt: 5 }]),
    selector: "#setup-ticket-title",
    words: ["Give it to the CEO. They can't start until Claude Code is installed. The download failed. Check that this machine can reach the internet.", "Try again"],
    absent: ["starts straight away"],
  },
  {
    name: "setup-installed",
    hash: "#setup",
    fixture: setupFixture([]),
    selector: "#setup-ticket-title",
    words: ["Give it to the CEO now. They start within a minute or so, if they are free."],
    absent: ["Claude Code isn't installed", "Try again"],
  },
  {
    name: "task-missing",
    hash: "#tickets/t1",
    fixture: ticketFixture(claudeWait),
    selector: '[data-testid="not-started"]',
    words: ["The CEO can't start this yet: Claude Code, the program the CEO runs on, isn't installed.", "The download failed. Check that this machine can reach the internet.", "Boss Man tries again in ", "Try again now"],
    absent: ["Failed"],
  },
  {
    name: "task-installed",
    hash: "#tickets/t1",
    fixture: ticketFixture({ code: "starting", agentId: "ceo1", agentName: "CEO" }),
    selector: '[data-testid="not-started"]',
    words: ["The CEO has this and will start in a moment."],
    absent: ["Claude Code isn't installed", "Try again"],
  },
] as const;

describe.skipIf(!can)("Claude Code missing screens (BOS-5077)", () => {
  for (const d of devices) {
    it(`${d.name}px: setup step and task page say the reason with Try again when missing, and start when installed`, async () => {
      for (const s of screens) {
        const page = (await browser!.newPage({ viewport: { width: d.width, height: d.height }, deviceScaleFactor: d.name === "390" ? 2 : 1, hasTouch: d.name === "390", isMobile: d.name === "390" })) as any;
        try {
          await stubApi(page, s.fixture as Record<string, unknown>);
          await page.addInitScript(() => localStorage.setItem("bm-side-collapsed", "1"));
          await page.goto(`${server!.resolvedUrls.local[0]}${s.hash}`, { waitUntil: "domcontentloaded" });
          const target = page.locator(s.selector).first();
          await target.waitFor({ timeout: 20_000 });
          await page.getByText(s.words[0]).first().waitFor({ timeout: 20_000 });
          const text = (await page.locator("body").innerText()) as string;
          for (const word of s.words) expect(text).toContain(word);
          for (const word of s.absent) expect(text).not.toContain(word);
          const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
          expect(over).toBeLessThanOrEqual(1);
          if (out) {
            mkdirSync(out, { recursive: true });
            await page.evaluate(() => window.scrollTo(0, 0));
            await page.screenshot({ path: path.join(out, `bos5077-${s.name}-${d.name}.png`), fullPage: true });
          }
        } finally {
          await page.close();
        }
      }
    });
  }
});
