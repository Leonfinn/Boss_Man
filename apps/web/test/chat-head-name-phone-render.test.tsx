import { afterAll, describe, expect, it } from "vitest";
import { API, launch, startVite, stubApi, type Browser, type Server } from "./real-page";

// BOS-3583: the chat header on a phone gave the agent's name about 65px, so "Iris - Developer" read "Iris - D…" and
// the owner could not tell who they were talking to. This mounts the real app at 390, 380 and 360px wide with a
// short name, a role-length name and a very long one, loads the real styles.css through the dev server in
// playwright's chromium, and measures the name's box: it must be wide enough to read, never cut by an ellipsis
// or a clip (all its text is inside its box), and the Download and search buttons must stay inside the screen.
// Skipped, not failed, where no browser is installed.

const browser: Browser | null = await launch();
const server: Server | null = browser ? await startVite() : null;
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

const scratch = process.env.BOSSMAN_SCRATCH;
const names = ["Iris - Developer", "Owen - Senior Developer", "Priya - Product Manager","Bartholomew Wolfeschlegelstein-Montgomery - Senior Infrastructure Developer"];
const widths = [390, 380, 360];

function fixtures(name: string) {
  const agent = { id: "a1", name, role: "worker", status: "idle", agentKind: "worker", companyId: "c1", model: null, fundingSourceId: null, paused: false, starred: true, duty: null };
  const company = { id: "c1", name: "Boss Man Co", mission: null, paused: false, ticketPrefix: "BOS", agents: [agent] };
  const items = Array.from({ length: 4 }, (_, i) => ({ id: `m${i}`, role: i % 2 ? "agent" : "owner", agentId: "a1", text: `Message number ${i}`, createdAt: new Date(2026, 11, 2, 10, i).toISOString(), attachments: [] }));
  return {
    ...API,
    "/api/companies": [company],
    "/api/companies/c1/chat/threads": [{ id: "a1", name, role: "worker", duty: null, state: "idle", last: null }],
    "/api/companies/c1/chat": { agentId: "a1", state: "idle", items, hasMore: false },
  };
}

describe.skipIf(!browser || !server)("chat header name on a phone (BOS-3583)", () => {
  for (const width of widths) {
    for (const name of names) {
      it(`${width}px: "${name.slice(0, 24)}" is shown whole and the buttons stay on screen`, async () => {
        const page = await browser!.newPage({ viewport: { width, height: 800 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
        try {
          await stubApi(page, fixtures(name));
          await page.goto(`${server!.resolvedUrls.local[0]}#/chat/c1/a1`, { waitUntil: "networkidle" });
          await page.waitForSelector(".messenger-head h2", { timeout: 15_000 });
          const got = await page.evaluate(() => {
            const h2 = document.querySelector(".messenger-head h2") as HTMLElement;
            const r = h2.getBoundingClientRect();
            const btn = (sel: string) => (document.querySelector(sel) as HTMLElement).getBoundingClientRect();
            const download = Array.from(document.querySelectorAll(".messenger-head .btn")).find((b) => /Download/.test((b as HTMLElement).innerText)) as HTMLElement;
            const search = btn(".chat-find-toggle");
            const d = download.getBoundingClientRect();
            return {
              text: h2.innerText,
              nameWidth: r.width,
              nameHeight: r.height,
              lineHeight: parseFloat(getComputedStyle(h2).lineHeight) || 20,
              clippedX: h2.scrollWidth - h2.clientWidth,
              clippedY: h2.scrollHeight - h2.clientHeight,
              ellipsis: getComputedStyle(h2).textOverflow === "ellipsis" && getComputedStyle(h2).whiteSpace === "nowrap",
              downloadRight: d.right,
              downloadLeft: d.left,
              searchRight: search.right,
              searchLeft: search.left,
              searchWidth: search.width,
              overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
              viewport: window.innerWidth,
            };
          });
          if (scratch) await page.screenshot({ path: `${scratch}/chat-head-${width}-${names.indexOf(name)}.png` });
          expect(got.text).toBe(name);
          // About 65px before (35px at 360). The box is as wide as the name needs, up to 200px, so a short name is
          // shown whole on one line and a long one gets room for a couple of words a line.
          expect(got.nameWidth).toBeGreaterThanOrEqual(100);
          if (name.length > 30) expect(got.nameWidth).toBeGreaterThanOrEqual(150);
          if (name.length <= 20) expect(got.nameHeight).toBeLessThan(got.lineHeight * 1.5);
          expect(got.ellipsis).toBe(false);
          expect(got.clippedX).toBeLessThanOrEqual(1);
          expect(got.clippedY).toBeLessThanOrEqual(1);
          // A longer name takes more lines, not fewer letters.
          if (name.length > 40) expect(got.nameHeight).toBeGreaterThan(got.lineHeight * 2.5);
          expect(got.downloadLeft).toBeGreaterThanOrEqual(0);
          expect(got.downloadRight).toBeLessThanOrEqual(got.viewport + 1);
          expect(got.searchLeft).toBeGreaterThanOrEqual(0);
          expect(got.searchRight).toBeLessThanOrEqual(got.viewport + 1);
          expect(got.searchWidth).toBeGreaterThanOrEqual(40);
          expect(got.overflow).toBeLessThanOrEqual(1);
        } finally {
          await page.close();
        }
      });
    }
  }
});
