import { mkdirSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { launch, openApp, startVite, type Page } from "./real-page";

// BOS-3624: every owner page starts with a "Skip to main content" link (WCAG 2.4.1). On the REAL page (Vite serving
// the app, `/api` from fixtures), so what is measured is what the owner gets: the first Tab stop is the skip link,
// it is out of the way until focused, it jumps past the whole side menu to the page, and the page's own first control
// comes next. Measured at the owner's desktop (1667) and at a 380px phone width. Skipped, not failed, without a
// browser or Vite.

const browser = await launch();
const server = await startVite();
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

const skip = !browser || !server;

// BOS-3979: a real ticket and its sub-resources, so `#/tickets/t1` mounts its own page (its `h1` title) rather than a
// "Ticket not found" block or a crash on a missing list. The shapes are the empty-but-real ones a new company sees
// (the same ones every-page-walk.test.ts uses for its `t1`).
const ticketApi: Record<string, unknown> = {
  "/api/tickets/t1": {
    id: "t1", number: 1, ref: "BOS-1", title: "Add a limiter", body: "What to build.", systemState: "in_progress",
    outcome: null, risk: "low", size: 2, repoUrl: null, defaultBranch: "main", landing: "merge", projectId: "p1",
    project: "Development", companyId: "c1", assignee: "Bungle - Web Developer", assigneeAgentId: "a1",
    featureId: null, milestoneId: null, blockedBy: [], createdAt: "2026-12-01T09:00:00Z", lastActivityAt: "2026-12-01T09:00:00Z",
    acceptanceCriteria: [],
  },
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
  // `TicketLinks` reads `/objectives` as an array of objectives (the shape every-page-walk.test.ts uses); the shared
  // default map in real-page.ts has `{ objectives, keyResults }`, which crashes the ticket page's link list.
  "/api/companies/c1/objectives": [],
};

// Before/after shots for the review, never in the repo (BOSSMAN_SCRATCH is the ticket's kept folder).
const scratch = process.env.BOSSMAN_SCRATCH;
const shot = async (name: string, page: Page) => {
  if (!scratch) return;
  try {
    mkdirSync(scratch, { recursive: true });
    await page.screenshot({ path: path.join(scratch, name) });
  } catch {
    /* a screenshot is not the test */
  }
};

/** Press Tab once and return the skip link's text if it took focus. Requires focus to be at the top first. */
async function firstTab(page: Page) {
  await page.evaluate(() => {
    (document.activeElement as HTMLElement | null)?.blur();
    const body = document.body as HTMLElement & { focus: () => void };
    body.setAttribute("tabindex", "-1");
    body.focus();
    body.removeAttribute("tabindex");
    window.scrollTo(0, 0);
  });
  await page.keyboard.press("Tab");
  return page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    return el?.classList.contains("skip-link") ? { text: el.textContent?.trim() } : null;
  });
}

/** A ticket and settings page take a route-specific element to prove the TARGET page has mounted (BOS-3979), not just
 *  a shell that already looked settled. */
type RouteWait = { title: RegExp; landmark: string };

/**
 * BOS-3979: wait until the app has finished swapping to `hash`, so the next Tab is measured on the settled page and not
 * mid render. `window.location.hash = …` fires `hashchange` asynchronously (see every-page-walk.test.ts), so a bare
 * "main has children and no Loading…" check can pass on the PREVIOUS route: the shell's `#main-content` and skip link
 * are the same, and the old page is still painted on the first poll. So this waits for the target route itself: the tab
 * title it sets, a route-specific landmark it renders, the old board (`.board-scroll`) gone, and no loading mark still
 * in flight. The Suspense placeholder (BOS-1843) says "Loading…", but `<Loader>` (BOS-3979) shows nothing for its first
 * second, so a bare `/^Loading/` test would miss it; `PageLoading` also always carries the class `muted`. Then one
 * animation frame so the browser has painted the new page.
 */
async function settled(page: Page, target: RouteWait) {
  await page.waitForFunction(
    (t: RouteWait) => {
      const main = document.getElementById("main-content");
      if (!main || !document.querySelector("a.skip-link")) return false;
      if (!t.title.test(document.title)) return false;
      if (!main.querySelector(t.landmark)) return false;
      if (document.querySelector(".board-scroll")) return false;
      // Still in flight: the Suspense "Loading…" placeholder, a page's own <Loader> (holds an empty role="status" for its
      // first second), or an error block instead of the page that was asked for.
      const placeholder = Array.from(main.querySelectorAll('[role="status"]')).some(
        (el) => /^Loading/.test((el.textContent ?? "").trim()) || el.classList.contains("muted"),
      );
      const error = main.querySelector('[role="alert"]');
      return !placeholder && !main.querySelector(".loader") && !error;
    },
    target,
    { timeout: 30_000 },
  );
  await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
}

/** Which element has focus, as a short label, and whether it is inside the page (main) rather than the menu (nav). */
async function focusWhere(page: Page) {
  return page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    if (!el) return { tag: "none", inMain: false, inNav: false, label: "" };
    return {
      tag: el.tagName.toLowerCase(),
      id: el.id,
      inMain: !!el.closest("main"),
      inNav: !!el.closest("nav"),
      label: (el.getAttribute("aria-label") ?? el.textContent ?? "").trim().slice(0, 60),
    };
  });
}

describe.skipIf(skip)("BOS-3624 Skip to main content (rendered on the real page)", () => {
  for (const size of [
    { name: "desktop 1667", width: 1667, height: 724, touch: true, sideCollapsed: false },
    { name: "phone 380", width: 380, height: 844, touch: true, sideCollapsed: true },
  ]) {
    it(`${size.name}: the first Tab stop is the skip link, and it jumps past the menu`, async () => {
      const page = await openApp(browser!, server!, { width: size.width, height: size.height, hasTouch: size.touch, sideCollapsed: size.sideCollapsed, hash: "#board/p1" });
      try {
        await shot(`bos-3624-unfocused-${size.width}.png`, page);
        // One real Tab from the top: keyboard users start here. The first Tab stop is the skip link, not a menu
        // entry (Collapse menu, the switcher, Search, Setup, then every menu item).
        const skipEl = await firstTab(page);
        expect(skipEl?.text, "first Tab is the skip link").toBe("Skip to main content");

        // It is out of the way until focused (still Tab-reachable, so never display:none), and on screen while
        // focused. Measured unfocused by focusing the page body, then focused again by Tab.
        const link = await page.evaluate(() => {
          const el = document.querySelector("a.skip-link") as HTMLElement | null;
          if (!el) return { present: false } as const;
          return { present: true, text: el.textContent?.trim(), display: getComputedStyle(el).display } as const;
        });
        expect(link.present).toBe(true);
        expect(link.text).toBe("Skip to main content");
        expect(link.display, "Tab can still reach it (not display:none)").not.toBe("none");

        // While the link has focus (from the Tab above) it is fully on screen.
        const focusedRect = await page.evaluate(() => {
          const el = document.querySelector("a.skip-link") as HTMLElement;
          const r = el.getBoundingClientRect();
          return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, focused: document.activeElement === el, winW: window.innerWidth, winH: window.innerHeight };
        });
        expect(focusedRect.focused).toBe(true);
        expect(focusedRect.top >= 0 && focusedRect.bottom > 0, `skip link on screen when focused: ${JSON.stringify(focusedRect)}`).toBe(true);
        expect(focusedRect.left >= 0 && focusedRect.right <= focusedRect.winW, `skip link fits the width at ${size.width}px: ${JSON.stringify(focusedRect)}`).toBe(true);
        await shot(`bos-3624-focused-${size.width}.png`, page);

        // Follow it: focus lands on the page, not the menu.
        await page.keyboard.press("Enter");
        await page.waitForFunction(() => document.activeElement?.id === "main-content", undefined, { timeout: 5_000 });
        await shot(`bos-3624-jumped-${size.width}.png`, page);
        const landed = await focusWhere(page);
        expect(landed.inMain, "following the link puts focus in the page").toBe(true);
        expect(landed.inNav, "following the link does not leave focus in the menu").toBe(false);

        // And the next Tab reaches the page's own control, not a menu item: it must not land back in the menu
        // (the ~13-20 sidebar stops this ticket is about).
        await page.keyboard.press("Tab");
        const next = await focusWhere(page);
        const tabbables = await page.evaluate(() => ({
          main: Array.from(document.querySelectorAll("main a, main button, main input, main select, main textarea, main [tabindex]:not([tabindex='-1'])")).length,
          afterMain: Array.from(document.querySelectorAll("main a, main button")).slice(0, 3).map((e) => (e.textContent ?? "").trim().slice(0, 30)),
        }));
        expect(next.inNav, `the next Tab from the page is not a menu item, got ${JSON.stringify(next)}; page controls ${JSON.stringify(tabbables)}`).toBe(false);
        // It should land on the page's own first control, not back at the top of the menu or the skip link.
        expect(next.label, `next Tab after the page: ${JSON.stringify(next)}`).not.toBe("Skip to main content");

        // The link itself never widens the page.
        const overflow = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
        expect(overflow.sw, `page scroll width ${JSON.stringify(overflow)}`).toBeLessThanOrEqual(overflow.cw);
      } finally {
        await page.close();
      }
    }, 120_000);
  }

  it("works on a ticket page and on Settings as well as the board", async () => {
    // One page for both routes: the skip link and the shell live outside the page, so they survive the hash move, and
    // opening the board once instead of twice halves this test's time on a slow runner (BOS-3979). Both routes still
    // check the first Tab is the skip link; only the page swaps between them. A real ticket is stubbed so `#/tickets/t1`
    // mounts its own page (its `h1` title) rather than a "Ticket not found" block.
    const page = await openApp(browser!, server!, {
      width: 1667,
      height: 724,
      sideCollapsed: false,
      hash: "#board/p1",
      api: ticketApi,
    });
    try {
      for (const route of [
        { hash: "#/tickets/t1", title: /^Ticket · /, landmark: "header.page-head h1" },
        { hash: "#/settings/c1", title: /^Settings · /, landmark: 'nav[aria-label="Settings"]' },
      ]) {
        await page.evaluate((h: string) => (window.location.hash = h), route.hash);
        // BOS-3979: the old `waitForTimeout(400)` pressed Tab before the lazy ticket/settings page had mounted on a slow
        // GitHub `check` runner, so the first Tab didn't land on the skip link. Wait for the target page to actually be up.
        await settled(page, { title: route.title, landmark: route.landmark });
        const skipEl = await firstTab(page);
        expect(skipEl?.text, `${route.hash}: first Tab is the skip link`).toBe("Skip to main content");
      }
    } finally {
      await page.close();
    }
  }, 120_000);

  it("adds nothing to the page: the board paints the same with the link present", async () => {
    const page = await openApp(browser!, server!, { width: 1667, height: 724, sideCollapsed: false, hash: "#board/p1" });
    try {
      // The link is clipped out above the page (position: absolute, top: -100px), so the first card's box is where
      // it would be without it: the shell is not pushed down.
      const geometry = await page.evaluate(() => {
        const nav = document.querySelector("nav.side") as HTMLElement;
        const main = document.querySelector("main") as HTMLElement;
        const firstCard = document.querySelector(".board-scroll .ticket") as HTMLElement;
        return {
          navTop: nav.getBoundingClientRect().top,
          mainTop: main.getBoundingClientRect().top,
          cardTop: firstCard.getBoundingClientRect().top,
        };
      });
      expect(Math.round(geometry.navTop)).toBe(0);
      expect(Math.round(geometry.mainTop)).toBe(0);
      expect(geometry.cardTop).toBeGreaterThan(0);
    } finally {
      await page.close();
    }
  }, 120_000);
});
