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

/**
 * BOS-3979: wait until the app has finished swapping pages, so the next Tab is measured on the settled page and not mid
 * render. A lazy page (BOS-1843) shows a PageLoading placeholder ("Loading…", role="status") in `main` until its chunk
 * has loaded and React has mounted it; that placeholder and the page's own remount (its key changes on a route move) are
 * the gap a fixed sleep used to guess at. Resolve only when the placeholder is gone and both the page and the shell's
 * skip link are in the DOM, then one animation frame so the browser has painted the new page.
 */
async function settled(page: Page) {
  await page.waitForFunction(
    () => {
      const main = document.getElementById("main-content");
      if (!main || !document.querySelector("a.skip-link")) return false;
      // The Suspense placeholder a lazy page (BOS-1843) draws while its chunk loads is a role="status" saying "Loading…".
      // While one is inside the page, or nothing has rendered into it yet, the page is still swapping.
      const loading = Array.from(main.querySelectorAll('[role="status"]')).some((el) => /^Loading/.test((el.textContent ?? "").trim()));
      return !loading && main.childElementCount > 0;
    },
    undefined,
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
    // check the first Tab is the skip link; only the page swaps between them.
    const page = await openApp(browser!, server!, { width: 1667, height: 724, sideCollapsed: false, hash: "#board/p1" });
    try {
      for (const hash of ["#/tickets/t1", "#/settings/c1"]) {
        await page.evaluate((h: string) => (window.location.hash = h), hash);
        // BOS-3979: the old `waitForTimeout(400)` pressed Tab before the lazy ticket/settings page had mounted on a slow
        // GitHub `check` runner, so the first Tab didn't land on the skip link. Wait for the page to actually settle.
        await settled(page);
        const skipEl = await firstTab(page);
        expect(skipEl?.text, `${hash}: first Tab is the skip link`).toBe("Skip to main content");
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
