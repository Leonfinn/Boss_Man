// @vitest-environment node
// Real-browser check of the Remove button on a skill (BOS-3616), done the way skills-attention-render.test.ts does it:
// the real app is mounted (Vite in-process) with a made-up skill with a very long name, one a link (the most buttons:
// Check for updates and Remove) and one written (Edit and Remove), at the owner's three sizes (Safari 1550, Brave
// 1667×724 touch, phone 390). It measures what jsdom cannot: the Remove button is on screen, inside the skill's
// panel, not overlapping its neighbours and not clipped, and the page never scrolls sideways.
// Skipped on a dev machine with no browser or Vite; at the merge gate a missing browser fails (CLAUDE.md).
import { mkdirSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { API, launch, startVite, stubApi, type Browser, type Server } from "./real-page";

const agents = [{ id: "a1", name: "Kate - Claude", role: "worker", status: "idle", agentKind: "claude", companyId: "c1", model: null, fundingSourceId: null, paused: false, starred: false, duty: null }];
const longName = "a-very-long-skill-name-that-keeps-going-and-going-well-past-the-width-of-the-panel";
const row = (id: string, source: string) => ({ id, name: `${longName}-${source}`, description: "Made-up skill, used to check the layout.", source, sourceUrl: source === "link" ? "https://example.com/acme/kit/skills/x" : null, sourceRef: null, pack: null, packUrl: null, sizeBytes: 1200, fileCount: 1, hasInstructions: true, updatedAt: new Date().toISOString(), agents: [] });
const detail = (id: string, source: string) => ({ ...row(id, source), files: [{ path: "SKILL.md", size: 100, text: "---\nname: x\ndescription: Made-up.\n---\n\nSteps.\n" }], requiresAddons: null, instructions: { path: "SKILL.md", body: "Steps.", empty: false, unreadable: false } });

const api: Record<string, unknown> = {
  ...API,
  "/api/companies": [{ id: "c1", name: "Boss Man Co", mission: null, paused: false, ticketPrefix: "BOS", agents }],
  "/api/companies/c1/skills": [row("s1", "link"), row("s2", "written")],
  "/api/companies/c1/skills/s1": detail("s1", "link"),
  "/api/companies/c1/skills/s2": detail("s2", "written"),
  "/api/companies/c1/skills/s1/history": [],
  "/api/companies/c1/skills/s2/history": [],
  "/api/companies/c1/skills/updates": {},
  "/api/companies/c1/skills/elsewhere": [],
  "/api/companies/c1/skill-proposals": [],
};

const browser: Browser | null = await launch();
const server: Server | null = browser ? await startVite() : null;
if ((!browser || !server) && process.env.BOSSMAN_MERGE_CHECK) {
  throw new Error("skill-remove-render: no browser or Vite at the merge gate; this test must run there");
}
beforeAll(() => {
  if (process.env.BOSSMAN_SCRATCH) mkdirSync(process.env.BOSSMAN_SCRATCH, { recursive: true });
});
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

const SIZES = [
  { name: "safari-1550", width: 1550, height: 1611, touch: false },
  { name: "brave-foldable-1667x724", width: 1667, height: 724, touch: true },
  { name: "phone-390", width: 390, height: 844, touch: true },
];

describe.skipIf(!browser || !server)("Remove on a skill in a real browser (BOS-3616)", () => {
  for (const size of SIZES) {
    for (const [id, source] of [["s1", "link"], ["s2", "written"]] as const) {
      it(`shows Remove whole and apart from the other buttons, on a ${source} skill at ${size.name}`, async () => {
        const page = await browser!.newPage({ viewport: { width: size.width, height: size.height }, deviceScaleFactor: 1, hasTouch: size.touch, isMobile: size.touch && size.width < 641 });
        try {
          await stubApi(page, api);
          await page.goto(`${server!.resolvedUrls.local[0]}#/skills/${id}`, { waitUntil: "domcontentloaded" });
          await page.waitForSelector("#skill-view header button", { timeout: 40_000 });
          const r = await page.evaluate(() => {
            const box = (e: Element) => {
              const b = e.getBoundingClientRect();
              return { l: b.left, r: b.right, y: b.top, y2: b.bottom, w: b.width, h: b.height };
            };
            const view = document.getElementById("skill-view")!;
            const buttons = [...view.querySelectorAll("header button")].map((b) => ({ text: (b as HTMLElement).innerText, ...box(b), clipped: b.scrollWidth > b.clientWidth + 1 }));
            return { view: box(view), buttons, docScroll: document.documentElement.scrollWidth, docClient: document.documentElement.clientWidth, viewScroll: view.scrollWidth - view.clientWidth };
          });
          const remove = r.buttons.find((b: { text: string }) => b.text === "Remove");
          expect(remove, JSON.stringify(r.buttons.map((b: { text: string }) => b.text))).toBeTruthy();
          expect(remove!.w).toBeGreaterThan(20);
          expect(remove!.h).toBeGreaterThan(16);
          expect(remove!.clipped).toBe(false);
          // Inside the skill's panel and on screen.
          expect(remove!.l).toBeGreaterThanOrEqual(r.view.l - 0.5);
          expect(remove!.r).toBeLessThanOrEqual(r.view.r + 0.5);
          expect(remove!.r).toBeLessThanOrEqual(r.docClient + 0.5);
          // Never over another button.
          for (const other of r.buttons) {
            if (other === remove) continue;
            const overlapX = Math.min(remove!.r, other.r) - Math.max(remove!.l, other.l);
            const overlapY = Math.min(remove!.y2, other.y2) - Math.max(remove!.y, other.y);
            expect(Math.min(overlapX, overlapY), `${other.text} overlaps Remove`).toBeLessThanOrEqual(1);
          }
          // The page never scrolls sideways.
          expect(r.docScroll).toBeLessThanOrEqual(r.docClient);
          expect(r.viewScroll).toBeLessThanOrEqual(1);
          if (process.env.BOSSMAN_SCRATCH) await page.screenshot({ path: path.join(process.env.BOSSMAN_SCRATCH, `skill-remove-${source}-${size.name}.png`), fullPage: true });
        } finally {
          await page.close();
        }
      }, 60_000);
    }
  }
});
