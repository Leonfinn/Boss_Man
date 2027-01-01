// Every-page walk (BOS-3761): the real built web app in Chromium opens each menu page (and a board and a ticket page)
// at the owner's desktop and phone sizes, and fails on a page error, the app's "This page hit an error" screen, a
// request with no canned answer, or a page that shows nothing. Settings has its own walk (settings-walk.test.ts).
// Skipped where the build or a browser is missing (the gate and GitHub build the app first).
import { createReadStream, existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_WATCHDOG } from "@boss-man/shared";
import { testMs, waitMs } from "./load-scaled-wait";
import { urlStub } from "./stub-fetch";

const DIST = path.join(path.resolve(fileURLToPath(new URL("..", import.meta.url))), "dist");
const built = existsSync(path.join(DIST, "index.html"));
const now = () => new Date().toISOString();
const agent = { id: "a1", name: "Bungle - Web Developer", role: "engineer", status: "idle", agentKind: "developer", companyId: "c1", model: null, fundingSourceId: null, paused: false, starred: false, duty: null };
const project = { id: "p1", companyId: "c1", name: "Development", repoUrl: "https://example.com/repo.git", defaultBranch: "main", verifyCommand: null, deepVerifyCommand: null, landing: "merge", gitHost: null, gitApiBase: null, starred: false, ticketCostCapMicros: null, monthlyCapMicros: null, archivedAt: null };
const company = { id: "c1", name: "Boss Man Co", mission: null, paused: false, ticketPrefix: "BOSS", nextTicketNumber: 12, agents: [agent], projects: [project] };
const card = (id: string, state: string, n: number) => ({ id, title: `Ticket number ${n}`, number: n, systemState: state, outcome: null, assigneeAgentId: "a1", assignedToOwner: false, dueDate: null, blockedBy: [], branch: "b", risk: "low", size: 2, planFirst: false, plan: null, planApprovedAt: null, featureId: null, body: null, lastActivityAt: now(), waitingOnOwner: false, reviewStage: state === "review" ? "awaiting_review" : null });
const board = { project, workingAgents: 0, withoutTicket: [], columns: (["ready", "in_progress", "blocked", "review", "done"] as const).map((state, i) => ({ id: `col${i}`, name: state, systemState: state, wipLimit: null, tickets: [card(`t${i}`, state, i + 1)] })) };
const ticket = { id: "t1", number: 1, ref: "BOSS-1", title: "Add a limiter", body: "What to build.", systemState: "in_progress", outcome: null, risk: "low", size: 2, repoUrl: "https://example.com/repo.git", defaultBranch: "main", landing: "merge", projectId: "p1", project: "Development", companyId: "c1", assignee: "Bungle - Web Developer", assigneeAgentId: "a1", featureId: null, milestoneId: null, blockedBy: [], createdAt: "2026-12-01T09:00:00Z", lastActivityAt: "2026-12-01T09:00:00Z" };
const lvl = { planApprover: "ceo", reviewer: "ceo", ownerSignoff: false };

// Every request the walked pages make, by path. There is no "anything else" answer (BOS-2451): a page that gains a
// request fails here with "no stub for GET /api/…" instead of reading a wrong shape and erroring only on GitHub.
// The answers are the empty-but-real shapes a new company sees, plus one agent, one project board and one ticket.
const api = urlStub({
  // The app shell, on every page.
  "/api/setup": { needsSetup: false },
  "/api/me": { username: "owner" },
  "/api/preferences": { singleLetterKeys: true, pinnedPages: [], keyboardTipSeen: true },
  "/api/setup-progress": { dismissed: true },
  "/api/companies/c1/setup-checklist": [],
  "/api/companies": [company],
  "/api/companies/c1/projects": [project],
  "/api/notifications": { items: [], unread: 0 },
  "/api/notifications/unseen": { count: 0 },
  "/api/runs": [],
  "/api/decisions": [],
  "/api/decisions/advised": [],
  "/api/decisions/with-team": [],
  "/api/decisions/closed-notices": [],
  "/api/decisions/tally": { open: 0, waiting: 0 },
  "/api/companies/c1/company-lessons": { lessons: [] },
  "/api/health": () => ({ role: "leader", version: "1.2.0", commit: "aaaaaaaaaaaa", colour: null, startedAt: now() }),
  "/api/maintenance": { on: false, last: null },
  "/api/kill-switch": { paused: false },
  "/api/feedback/unprocessed": {},
  "/api/risk-tiers": [],
  // Dashboard and Decisions.
  "/api/companies/c1/dashboard": { agents: [], stats: { agents: 1, running: 0, paused: 0, inProgress: 0, inReview: 0, open: 0, blocked: 0, decisionsWaiting: 0, monthCostMicros: 0, monthSubscriptionTokens: { input: 0, output: 0 }, monthSubscriptionRuns: 0, monthSubscriptionUnrecorded: 0 }, runsByDay: [], ticketsByDay: [], recentTickets: [] },
  "/api/companies/c1/start-block": { items: [], noFunding: [] },
  // A company that was not imported has no import checklist: the server answers 404 and the card hides itself.
  "/api/companies/c1/import-checklist": () => new Response(JSON.stringify({ error: "not imported" }), { status: 404 }),
  // Chat, Projects, the board.
  "/api/companies/c1/chat/threads": [{ id: "a1", name: agent.name, role: "worker", duty: null, state: "idle", last: null }],
  "/api/companies/c1/chat": { agentId: "a1", items: [], hasMore: false, state: "idle", live: null },
  "/api/companies/c1/projects-summary": { projects: [] },
  "/api/companies/c1/objectives": [],
  "/api/projects/p1/board": board,
  "/api/projects/p1/review-policy": { policy: null },
  // BOS-3670: the project's own agent instruction files panel on the Projects page.
  "/api/projects/p1/instruction-review": { status: "no_files", held: false, files: [] },
  // The project's "Check command" picker detects presets by POST when it opens.
  "/api/projects/p1/check-presets": { detected: [], standard: [], none: { id: "none", label: "None", command: null, plain: "No check", needs: [] }, tools: null, error: null },
  "/api/projects/p1/github-watch": { enabled: false, repo: "", intervalMinutes: 15, watchAlerts: false, alertsHeldBy: null, watchIssues: false, watchDiscussions: false, skipLogins: [], status: "off", lastError: null, lastRunAt: null, lastNewNotes: 0, backoffUntil: null, hasToken: false, tokenName: "" },
  // Product: Roadmap, Features, Feedback, Plan.
  "/api/roadmap": [],
  "/api/roadmap/features": [],
  "/api/companies/c1/features": { settings: { demandWeight: 1, ceoTriage: false }, drivers: [], maxDemand: 0, features: [] },
  "/api/companies/c1/feedback-settings": { demandWeight: 1, ceoTriage: false, portalEnabled: false, portalToken: null, portalTitle: null, portalIntro: null, hasLogo: false, drivers: [], areas: [] },
  "/api/companies/c1/feedback": [],
  "/api/companies/c1/feedback-summary": { waiting: 0, oldest: null, week: { portal: 0, github: 0, owner: 0 } },
  "/api/companies/c1/plan": { nodes: [], edges: [], columns: [] },
  // Merge queue: the shell's badge reads the counts from the same answer the page reads in full.
  "/api/companies/c1/merge-queue": { companyId: "c1", slots: 1, running: [], waiting: [], recent: [], waitingCount: 0, lineCount: 0, stuckCount: 0 },
  "/api/companies/c1/check-queue": { slots: 1, running: 0, rows: [] },
  // Wiki.
  "/api/companies/c1/wiki": [],
  "/api/companies/c1/wiki-semantic": { enabled: false, baseUrl: "", model: "", dims: 768, secretId: null, ownerAnswers: false, ticketMeaning: false },
  "/api/secrets": [],
  // Team: Agents, Skills, Engagements.
  "/api/companies/c1/agents": [{ ...agent, retiredAt: null, current: null, openTickets: 0, pa: null, month: { costMicros: 0, runs: 0, tokens: 0 } }],
  "/api/agents/a1/record": { days: 30, finished: 0, runs: 0, failedRuns: 0, passedFirstTime: 0, sendBacks: 0, medianMergeMs: null, costPerFinishedMicros: null, recent: [] },
  "/api/agent-templates": { templates: [] },
  "/api/funding-sources": [],
  "/api/companies/c1/funding-sources": [],
  "/api/companies/c1/models": { runner: {}, api: [] },
  "/api/companies/c1/review-policy": { trivial: lvl, low: lvl, medium: lvl, high: { ...lvl, ownerSignoff: true }, critical: { ...lvl, ownerSignoff: true } },
  "/api/companies/c1/skills": [],
  "/api/companies/c1/skills/updates": {},
  "/api/companies/c1/skills/elsewhere": [],
  "/api/companies/c1/skill-proposals": [],
  "/api/engagements": [],
  // Activity: Runs, Scrum Master log, Workflow report.
  "/api/runs/recent": [],
  "/api/runs/reasons": [],
  "/api/companies/c1/wakes/waiting": [],
  "/api/companies/c1/watchdog": { settings: DEFAULT_WATCHDOG, scrumMaster: null, lastSweepAt: null, trippedAt: null, trippedReason: null, openFlags: 0 },
  "/api/companies/c1/watchdog/issues": [],
  "/api/companies/c1/watchdog/actions": [],
  "/api/companies/c1/retros/latest": { retro: null, changes: [] },
  "/api/companies/c1/workflow": { days: 14, costBasis: null, byRole: [], byAgent: [], handoffs: [], features: [], sizes: [], sizeNotes: [] },
  // One ticket page.
  "/api/tickets/t1": ticket,
  "/api/tickets/t1/artifacts": [],
  "/api/tickets/t1/images": [],
  "/api/tickets/t1/links": { waitsOn: [], blocks: [], blockedBy: [] },
  "/api/tickets/t1/reviews": [],
  "/api/tickets/t1/landing": { landing: null },
  "/api/tickets/t1/record": { runs: { total: 0, errored: 0 }, spendMicros: 0, capMicros: null, lastCheck: null, currentCheck: null, filesChanged: null },
  "/api/tickets/t1/checks": { checks: [] },
  "/api/tickets/t1/state-history": { state: "in_progress", complete: true, transitions: [] },
  "/api/tickets/t1/messages": { items: [], hasMore: false, live: null },
  "/api/tickets/t1/runs": [],
  "/api/tickets/t1/related": { feature: null, parent: null, subtasks: [], peers: [], waitsOn: [], blocks: [], mentioned: [] },
});

let server: Server | undefined;
let base = "";
const mime = (f: string) => (f.endsWith(".js") ? "text/javascript" : f.endsWith(".css") ? "text/css" : f.endsWith(".html") ? "text/html" : "application/octet-stream");
beforeAll(async () => {
  server = createServer((req, res) => {
    const p = new URL(req.url ?? "/", "http://x").pathname;
    if (p.startsWith("/api/")) {
      const a = api.answer(req.url ?? "/", { method: req.method });
      // A route may answer with a Response, for a status other than 200.
      if (a.found && a.body instanceof Response) {
        const r = a.body;
        void r.text().then((t) => {
          res.writeHead(r.status, { "content-type": "application/json" });
          res.end(t);
        });
        return;
      }
      res.writeHead(a.found ? 200 : 404, { "content-type": "application/json" });
      res.end(JSON.stringify(a.found ? a.body : { error: `no stub for ${req.method} ${p}` }));
      return;
    }
    const file = path.join(DIST, p === "/" ? "index.html" : p);
    const use = existsSync(file) && !file.endsWith(path.sep) ? file : path.join(DIST, "index.html");
    res.writeHead(200, { "content-type": mime(use) });
    createReadStream(use).pipe(res);
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
  const a = server!.address();
  base = `http://127.0.0.1:${typeof a === "object" && a ? a.port : 0}`;
});
afterAll(async () => {
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
});

/* eslint-disable @typescript-eslint/no-explicit-any */
async function launch(): Promise<any | null> {
  let chromium: any;
  try {
    const req = createRequire(import.meta.url);
    try {
      chromium = req("playwright").chromium;
    } catch {
      chromium = req("playwright-core").chromium;
    }
  } catch {
    console.warn("every-page-walk: playwright is not installed; the browser walk was skipped");
    return null;
  }
  for (const executablePath of ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", undefined]) {
    try {
      return await chromium.launch({ ...(executablePath ? { executablePath } : {}), args: ["--no-sandbox", "--disable-dev-shm-usage"] });
    } catch (e) {
      console.warn(`every-page-walk: launch ${executablePath ?? "bundled"} failed: ${String(e).slice(0, 300)}`);
    }
  }
  console.warn("every-page-walk: no Chromium could be launched; the browser walk was skipped");
  return null;
}

/** The menu's pages, as the ticket names them. The walk also reads the menu itself at desktop size and fails if it
 *  links a page missing here, so a new menu page is walked from the day it is added. */
const MENU = ["dashboard", "decisions", "notifications", "chat", "projects", "roadmap", "features", "feedback", "plan", "merge-queue", "wiki", "agents", "skills", "engagements", "runs", "scrum-master", "workflow"];
/** Pages reached from the menu rather than in it: a project's board and a ticket. */
const EXTRA = ["board/p1", "tickets/t1"];
const SIZES = [
  { name: "desktop", width: 1550, height: 1611, touch: false },
  { name: "phone", width: 390, height: 844, touch: true },
];

/** The page's own text and headings: the main area without the banners above every page. */
function pageContent(page: any): Promise<{ text: string; headings: string[] }> {
  return page.evaluate(() => {
    const main = document.getElementById("main-content");
    if (!main) return { text: "", headings: [] };
    const copy = main.cloneNode(true) as HTMLElement;
    copy.querySelectorAll(".banner, .update-banner").forEach((b) => b.remove());
    const headings = [...copy.querySelectorAll("h1, h2, h3, [role=heading]")].map((h) => (h.textContent ?? "").trim()).filter(Boolean);
    return { text: (copy.textContent ?? "").trim(), headings };
  });
}

describe.skipIf(!built)("BOS-3761 every menu page opens with no error and is not blank", () => {
  for (const vp of SIZES)
    it(`opens each menu page, a board and a ticket at ${vp.name}`, async () => {
      const browser = await launch();
      if (!browser) return;
      try {
        const page = await browser.newPage({ viewport: { width: vp.width, height: vp.height }, hasTouch: vp.touch });
        const errors: string[] = [];
        page.on("pageerror", (e: any) => errors.push(String(e)));
        const problems: string[] = [];
        if (vp.name === "desktop") {
          await page.goto(`${base}/#/dashboard`);
          await page.waitForSelector("a.nav[href='#/workflow']", { timeout: waitMs() }).catch(() => undefined);
          // A menu link's page is its first path part (Merge queue links "#/merge-queue/c1", an agent "#/chat/c1/a1").
          // Settings has its own walk; a project's board and pinned shortcuts are not menu pages.
          const hrefs: string[] = await page.locator("a.nav").evaluateAll((as: any[]) => as.map((a) => a.getAttribute("href") ?? ""));
          const linked = [...new Set(hrefs.map((h) => h.replace(/^#\//, "").split("/")[0] ?? ""))];
          const unwalked = linked.filter((id) => id && !["settings", "board", "tickets", "setup", "shortcut-gone"].includes(id) && !MENU.includes(id));
          expect(unwalked, "menu pages this walk does not open: add them to MENU (and their stubs)").toEqual([]);
          expect(MENU.filter((id) => !linked.includes(id)), "pages in MENU the menu no longer links").toEqual([]);
          api.takeMisses();
        }
        for (const id of [...MENU, ...EXTRA]) {
          // A blank page in between gives each page a clean start (a hash change keeps the old page on screen a moment).
          await page.goto("about:blank");
          const before = errors.length;
          await page.goto(`${base}/#/${id}`);
          // Wait, with a deadline, for the page to draw something other than a loading line.
          await page
            .waitForFunction(
              () => {
                const main = document.getElementById("main-content");
                const t = (main?.innerText ?? "").trim();
                return t.length > 0 && !/^Loading[.…]*$/i.test(t) && !main?.querySelector("[aria-busy='true']");
              },
              undefined,
              { timeout: waitMs(), polling: 100 },
            )
            .catch(() => undefined);
          // Let the page's own follow-up requests land: wait until nothing has been asked for a moment.
          await page.waitForLoadState("networkidle", { timeout: waitMs() }).catch(() => undefined);
          const { text, headings } = await pageContent(page);
          const crashed = await page.locator("#main-content [role=alert]", { hasText: "This page hit an error" }).count();
          const misses = api.takeMisses();
          if (crashed) problems.push(`${id}: shows "This page hit an error": ${JSON.stringify((await page.locator("#main-content [role=alert]").first().innerText()).slice(0, 400))}`);
          // Blank: no heading in the main content (every page names itself), or only a loading line.
          else if (!headings.length || /^Loading[.…]*$/i.test(text)) problems.push(`${id}: blank page, no heading (shows ${JSON.stringify(text.slice(0, 80))})`);
          if (errors.length > before) problems.push(`${id}: page error ${errors.slice(before).join(" | ").slice(0, 400)}`);
          if (misses.length) problems.push(`${id}: requests with no stub: ${JSON.stringify(misses)}`);
        }
        expect(problems, `${vp.name}: pages that are broken`).toEqual([]);
        await page.close();
      } finally {
        await browser.close();
      }
    }, testMs(180_000));
});
