// @vitest-environment node
// BOS-3335: a rendering check for "Paid from" following the model on the agent settings form. The built web app is
// served to Chromium with made-up agents and funding sources, at desktop (Brave 1667) and phone (390) width. It
// measures what jsdom cannot: the picked source's line is on the page, fits the window, and the form doesn't scroll
// sideways. Before/after screenshots go to BOSSMAN_SCRATCH. Skipped, not failed, where the build or a browser is missing.
import { createReadStream, existsSync, mkdirSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const DIST = path.join(path.resolve(fileURLToPath(new URL("..", import.meta.url))), "dist");
const built = existsSync(path.join(DIST, "index.html"));

const now = () => new Date().toISOString();
const company = { id: "c1", name: "Boss Man Co", mission: null, paused: false, ticketPrefix: "BOS", nextTicketNumber: 12, agents: [], projects: [], createdAt: "2026-11-01T00:00:00Z" };
const agent = { id: "a1", name: "Ada", companyId: "c1", role: "worker", agentKind: "opencode", model: "synthetic/model-x", fundingSourceId: "c", paused: false, starred: false, duty: "Builds the pages", title: "Engineer", template: null, instructions: "", funding: "Claude Max", fundingKind: "subscription", retiredAt: null, status: "idle", current: null, openTickets: 0, pa: null, month: { costMicros: 12345, runs: 1, tokens: 400 }, createdAt: "2026-11-02T00:00:00Z" };
const sources = [
  { id: "s", name: "Synthetic", kind: "subscription", provider: "synthetic", monthlyGrantMicros: null },
  { id: "c", name: "Claude Max", kind: "subscription", provider: "anthropic", monthlyGrantMicros: null, fallbackRank: 1 },
  { id: "c2", name: "Claude Max 2", kind: "subscription", provider: "anthropic", monthlyGrantMicros: null, fallbackRank: 2 },
];

function answer(p: string): unknown {
  if (p === "/api/setup") return { needsSetup: false };
  if (p === "/api/me") return { username: "owner" };
  if (p === "/api/setup-progress") return { dismissed: true };
  if (p === "/api/companies") return [company];
  if (p === "/api/notifications") return { items: [], unread: 0 };
  if (p === "/api/notifications/unseen") return { count: 0 };
  if (["/api/runs", "/api/decisions", "/api/decisions/advised", "/api/decisions/with-team", "/api/decisions/closed-notices", "/api/devices", "/api/agent-templates"].includes(p)) return p === "/api/agent-templates" ? { templates: [] } : [];
  if (p === "/api/funding-sources" || p === "/api/companies/c1/funding-sources") return sources;
  if (p === "/api/health") return { role: "leader", version: "1.2.0", commit: "aaaaaaaaaaaa", colour: null, startedAt: now() };
  if (p === "/api/bluegreen" || p === "/api/self-deploy") return { enabled: false };
  if (p === "/api/kill-switch") return { paused: false };
  if (p === "/api/maintenance") return { on: false, last: null };
  if (p === "/api/runner-report") return { live: [], update: null };
  if (p === "/api/release-watch") return { active: false };
  if (p === "/api/companies/c1/agents") return [agent];
  if (p === "/api/agents") return [agent];
  if (p === "/api/companies/c1/review-policy") return { trivial: { planApprover: "ceo", reviewer: "ceo", ownerSignoff: false }, low: { planApprover: "ceo", reviewer: "ceo", ownerSignoff: false }, medium: { planApprover: "ceo", reviewer: "ceo", ownerSignoff: false }, high: { planApprover: "ceo", reviewer: "ceo", ownerSignoff: false }, critical: { planApprover: "ceo", reviewer: "ceo", ownerSignoff: false } };
  if (p === "/api/agents/a1/record") return { days: 30, finished: 0, passedFirstTime: 0, sendBacks: 0, medianMergeMs: null, costPerFinishedMicros: null, recent: [] };
  if (p === "/api/agents/a1/history") return [];
  if (p === "/api/companies/c1/projects") return [];
  if (p === "/api/companies/c1/models") return { runner: {}, api: [] };
  if (p.startsWith("/api/decisions/tally")) return { open: 0, waiting: 0 };
  return {};
}

let server: Server | undefined;
let base = "";
const type = (f: string) => (f.endsWith(".js") ? "text/javascript" : f.endsWith(".css") ? "text/css" : f.endsWith(".html") ? "text/html" : "application/octet-stream");

beforeAll(async () => {
  server = createServer((req, res) => {
    const p = new URL(req.url ?? "/", "http://x").pathname;
    if (p.startsWith("/api/")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(answer(p)));
      return;
    }
    const file = path.join(DIST, p === "/" ? "index.html" : p);
    const use = existsSync(file) && !file.endsWith(path.sep) ? file : path.join(DIST, "index.html");
    res.writeHead(200, { "content-type": type(use) });
    createReadStream(use).pipe(res);
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
  const addr = server!.address();
  base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
});
afterAll(async () => {
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
});

/* eslint-disable @typescript-eslint/no-explicit-any */
async function launch(): Promise<any | null> {
  let chromium: any;
  try {
    chromium = createRequire(import.meta.url)("playwright").chromium;
  } catch {
    return null;
  }
  for (const executablePath of ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", undefined]) {
    try {
      return await chromium.launch(executablePath ? { executablePath, args: ["--no-sandbox"] } : { args: ["--no-sandbox"] });
    } catch {
      /* try the next one */
    }
  }
  return null;
}

const shots = process.env.BOSSMAN_SCRATCH;
const saveShot = async (name: string, page: any) => {
  if (!shots) return;
  try {
    mkdirSync(shots, { recursive: true });
    await page.screenshot({ path: path.join(shots, name) });
  } catch {
    /* a screenshot is not the test */
  }
};

const SIZES = [
  { name: "desktop-1667", width: 1667, height: 724, touch: true },
  { name: "phone-390", width: 390, height: 844, touch: true },
];

// The browser is launched once for the file: a missing one skips the tests (which the merge gate fails unless the
// file is on the skip list), never silently passes them.
const browser = await launch();
afterAll(async () => {
  await browser?.close();
});

describe.skipIf(!built || !browser)("BOS-3335 Paid from follows the model in a real browser", () => {
  for (const s of SIZES) {
    it(`${s.name}: the picked source shows, fits, and the form doesn't scroll sideways`, async () => {
      const ctx = await browser!.newContext({ viewport: { width: s.width, height: s.height }, hasTouch: s.touch, deviceScaleFactor: 1 });
      try {
        const page = await ctx.newPage();
        await page.goto(`${base}/#/agents/c1`, { waitUntil: "domcontentloaded" });
        // Before: the agent list.
        await page.waitForSelector(".agent-card .agent-name", { timeout: 15_000 }).catch(async (e: Error) => {
          const err = await page.evaluate(() => (window as unknown as { __ERR__?: string }).__ERR__ ?? document.body.innerText);
          throw new Error(`${e.message}\nPage text: ${String(err).slice(0, 800)}`);
        });
        await saveShot(`bos-3335-before-${s.name}.png`, page);
        // Open the agent's settings: the form shows "Paid from changed: Claude Max → Synthetic."
        await page.getByRole("button", { name: agent.name, exact: true }).click();
        await page.waitForSelector(".agent-edit", { timeout: 10_000 });
        const line = await page.getByText("Paid from changed: Claude Max → Synthetic.").first().isVisible();
        expect(line, "the changed-source line is on the form").toBe(true);
        const overflow = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
        expect(overflow.sw, `page scroll width ${JSON.stringify(overflow)}`).toBeLessThanOrEqual(overflow.cw);
        // Bring the Paid from field into view so the phone shot shows it, not just the top of the form.
        await page.getByText("Paid from changed: Claude Max → Synthetic.").first().scrollIntoViewIfNeeded();
        await saveShot(`bos-3335-after-${s.name}.png`, page);
      } finally {
        await ctx.close();
      }
    }, 60_000);
  }
});
