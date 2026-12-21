import { createReadStream, existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect } from "vitest";
import { build } from "../scripts/build.mjs";
import { describeInBrowsers, type Page } from "./site-browser.js";

// BOS-3781: the keyboard fixes from the BOS-3780 accessibility walk, measured in a real browser on the built site:
//   1. a focus ring you can see on light pages (ink, at least 3:1 against what is behind it, WCAG 1.4.11), with the
//      amber ring kept on the dark header and dark sections;
//   2. the guide list, taller than the window, scrolls inside the window, stays a navigation landmark, and its
//      scroller is a named region reachable by Tab;
//   3. on a phone the Menu button comes before the links it opens, so Enter then Tab goes into the menu; the open menu
//      closes when focus leaves it.
// The build and server follow layout.test.ts: the pages link /styles.css and /menu.js from the site root, so they are
// served over HTTP. Every case runs in Chromium and in WebKit through the shared harness (BOS-4146), so a ring Safari's
// engine draws badly, or fails to draw, fails here. A ring is checked as drawn (a real box on screen with an outline or
// inset shadow of at least 2px), not only as a declared style.

let tmp = "";
let out = "";
let server: Server | undefined;
let base = "";
const contentType = (file: string) =>
  ({ ".css": "text/css", ".js": "text/javascript", ".html": "text/html", ".xml": "application/xml" })[path.extname(file)] ?? "application/octet-stream";

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "site-keyboard-"));
  out = path.join(tmp, "dist");
  build({ outDir: out, siteUrl: "", portalUrl: "" });
  server = createServer((req, res) => {
    const p = decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname);
    const clean = path.normalize(p).replace(/^(\.\.[/\\])+/, "");
    const page = clean === "/" || clean === path.sep ? "index.html" : clean.endsWith("/") ? path.join(clean, "index.html") : clean;
    const file = path.join(out, existsSync(path.join(out, page)) || path.extname(page) ? page : `${page}.html`);
    if (!existsSync(file) || file.endsWith(path.sep)) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-type": contentType(file) });
    createReadStream(file).pipe(res);
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const address = server!.address();
  base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
});

// The ring's own colour, its thickness, and the contrast between it and the colour behind it, for the focused element
// (or the element at a point on the page). Works out the background by walking up to the first non-transparent one.
function focusProbe() {
  type Rgb = { r: number; g: number; b: number; a: number };
  const parse = (value: string): Rgb => {
    const m = /rgba?\(([^)]+)\)/.exec(value);
    const parts = m ? m[1].split(/[\s,/]+/).filter(Boolean).map(Number) : [0, 0, 0, 1];
    return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 };
  };
  const lum = (c: Rgb) => {
    const ch = (v: number) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * ch(c.r) + 0.7152 * ch(c.g) + 0.0722 * ch(c.b);
  };
  const contrast = (a: Rgb, b: Rgb) => {
    const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  };
  // The ring is drawn 3px outside the element (outline-offset 3px), so it sits on the surface behind the element, not
  // on the element's own fill (the reviewer's fault: an amber Install button in the dark header was measured against
  // its own amber fill, hiding an ink ring on the --night bar at 1:1; and the skip link, floating over the same bar,
  // was read against the light page). Sample the real painted surface at the ring point: hide the element so
  // elementFromPoint cannot return it, find what is actually on top at that point, and walk up from it for the first
  // real background colour (so a nested dark bar is found, not the body behind it). If nothing solid is over the point,
  // fall back to the nearest ancestor whose box overlaps it and has a background.
  const background = (el: Element, width: number): Rgb => {
    const box = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    const pad = (parseFloat(cs.outlineOffset) || 0) + width + 1;
    const x = Math.max(0, Math.min(window.innerWidth - 1, box.left + box.width / 2));
    const y = Math.max(1, box.top - pad);
    const solid = (node: Element): Rgb | null => {
      const c = parse(getComputedStyle(node).backgroundColor);
      return c.a > 0 ? c : null;
    };
    const leaf = (start: Element | null): Rgb | null => {
      for (let e = start; e; e = e.parentElement) {
        const c = solid(e);
        if (c) return c;
      }
      return null;
    };
    const prev = (el as HTMLElement).style.visibility;
    (el as HTMLElement).style.visibility = "hidden";
    let hit: Element | null = document.elementFromPoint(x, y);
    (el as HTMLElement).style.visibility = prev;
    if (hit === el) hit = el.parentElement;
    const found = leaf(hit);
    if (found) return found;
    for (let e = el.parentElement; e; e = e.parentElement) {
      const r = e.getBoundingClientRect();
      if (x < r.left || x > r.right || y < r.top || y > r.bottom) continue;
      const c = solid(e);
      if (c) return c;
    }
    return { r: 255, g: 255, b: 255, a: 1 };
  };
  const fill = (el: Element): Rgb => {
    for (let e: Element | null = el; e; e = e.parentElement) {
      const c = parse(getComputedStyle(e).backgroundColor);
      if (c.a > 0) return c;
    }
    return { r: 255, g: 255, b: 255, a: 1 };
  };
  (window as unknown as { ringOf: (el: Element) => { colour: Rgb; width: number; ratio: number; drawn: boolean } }).ringOf = (el) => {
    const cs = getComputedStyle(el);
    const box = el.getBoundingClientRect();
    // Drawn, not only declared: the element has a real box on screen and the ring is at least 2px of outline or inset
    // shadow. A ring on a collapsed or hidden element is drawn nowhere, however its style reads.
    const shown = box.width > 0 && box.height > 0 && cs.visibility !== "hidden" && cs.display !== "none";
    // A dense list row draws an inset ring (box-shadow inset) inside the row, over the row's own fill, so neighbours
    // never touch it (BOS-3781): read that ring and measure it against the row's fill. Chromium writes the value
    // "rgb(...) 0px 0px 0px 3px inset", so the inset word comes last.
    if (cs.boxShadow && cs.boxShadow.includes("inset")) {
      const m = /rgba?\([^)]+\)/.exec(cs.boxShadow);
      const lengths = [...cs.boxShadow.matchAll(/(\d+(?:\.\d+)?)px/g)].map((x) => parseFloat(x[1]));
      const w = lengths.length >= 4 ? lengths[3] : 0;
      if (m && w >= 2) return { colour: parse(m[0]), width: w, ratio: contrast(parse(m[0]), fill(el)), drawn: shown };
    }
    const width = cs.outlineStyle === "none" ? 0 : parseFloat(cs.outlineWidth) || 0;
    const colour = parse(cs.outlineColor);
    return { colour, width, ratio: contrast(colour, background(el, width)), drawn: shown && width >= 2 };
  };
}

const RULE = `(${focusProbe.toString()})();`;

type RingWindow = Window & { ringOf: (el: Element) => { colour: { r: number; g: number; b: number }; width: number; ratio: number; drawn: boolean } };

const newPage = async (browser: import("./site-browser.js").Browser, width: number, height: number) => {
  const page = await browser.newPage({ viewport: { width, height } });
  await page.addInitScript({ content: RULE });
  return page;
};

const visit = async (page: Page, route = "/") => {
  await page.goto(`${base}${route}`, { waitUntil: "load" });
};

// The header's own links are dark-page links; a main-section link or button is what a light page shows.
describeInBrowsers("A focus ring you can see on light pages and dark ones (BOS-3781)", (browserTest) => {
  browserTest("on the home page and a guide page, at 1667 and 390 px, the ring is at least 3:1 on every link and button", async (browser) => {
    const routes = ["/", "/guides/install-boss-man"];
    const sizes = [
      [1667, 1100],
      [390, 780],
    ];
    for (const width of sizes) {
      const page = await newPage(browser, width[0], width[1]);
      try {
        for (const route of routes) {
          await visit(page, route);
          const weak = await page.evaluate(() => {
            const win = window as unknown as RingWindow;
            const out: string[] = [];
            const els = [...document.querySelectorAll("a, button")].filter((el) => {
              const box = el.getBoundingClientRect();
              // Only things a keyboard user can actually see: a link inside a collapsed <details> (the guide list on a
              // phone) has no real box, and focusing it measures a ring no one sees.
              const inClosedDetails = el.closest("details:not([open])");
              return box.width > 0 && box.height > 0 && !inClosedDetails;
            }) as HTMLElement[];
            for (const el of els) {
              el.focus();
              const ring = win.ringOf(el);
              // Drawn as well as contrast: a ring below 2px, or on an element that draws no box, fails here.
              if (!ring.drawn || ring.width < 2 || ring.ratio < 3) {
                const chain = [];
                for (let e = el; e; e = e.parentElement) chain.push(e.tagName + (typeof e.className === "string" && e.className ? "." + e.className.trim().split(/\s+/).join(".") : ""));
                out.push(`${el.tagName}.${el.className} "${el.textContent?.trim().slice(0, 30)}" ${ring.ratio.toFixed(2)}:1 drawn=${ring.drawn} ring=${getComputedStyle(el).outlineColor} chain=${chain.slice(0, 6).join(" < ")}`);
              }
            }
            return out;
          });
          expect(weak, `${route} at ${width[0]}px`).toEqual([]);
        }
      } finally {
        await page.close();
      }
    }
  }, 120_000);

  // The every-link sweep above skips the phone menu's links (no box while the panel is closed). Open it and measure
  // those links too: they sit on the dark panel under the header, so their rings must be amber there (Rex's point 3).
  browserTest("at 390 px with the menu open, every menu link keeps a ring you can see on the dark panel", async (browser) => {
    const page = await newPage(browser, 390, 800);
    try {
      await visit(page, "/");
      await page.evaluate(() => (document.querySelector(".menu") as HTMLElement).click());
      const weak = await page.evaluate(() => {
        const win = window as unknown as RingWindow;
        const out: string[] = [];
        for (const el of [...document.querySelectorAll(".top nav a")] as HTMLElement[]) {
          const box = el.getBoundingClientRect();
          if (box.width <= 0 || box.height <= 0) continue;
          el.focus();
          const ring = win.ringOf(el);
          if (!ring.drawn || ring.width < 2 || ring.ratio < 3) out.push(`${el.tagName}.${el.className} "${el.textContent?.trim().slice(0, 20)}" ${ring.ratio.toFixed(2)}:1 drawn=${ring.drawn}`);
        }
        return out;
      });
      expect(weak, "open-menu links at 390px").toEqual([]);
    } finally {
      await page.close();
    }
  }, 60_000);

  browserTest("the header keeps the amber ring, which is 9:1 on the dark bar", async (browser) => {
    const page = await newPage(browser, 1667, 1100);
    try {
      await visit(page, "/");
      const ring = await page.evaluate(() => {
        const win = window as unknown as RingWindow;
        const link = document.querySelector(".top nav a") as HTMLElement;
        link.focus();
        return win.ringOf(link);
      });
      expect(ring.drawn).toBe(true);
      expect(ring.width).toBeGreaterThanOrEqual(2);
      expect(ring.ratio).toBeGreaterThanOrEqual(3);
      // Amber, not ink: the bar is dark, and the walk found amber fine there.
      expect(ring.colour.r).toBeGreaterThan(200);
      expect(ring.colour.b).toBeLessThan(150);
    } finally {
      await page.close();
    }
  }, 60_000);

  // The ring sits outside the element, so an amber Install button in the dark header still needs an amber ring (on the
  // --night bar), never ink: ink on --night is about 1:1. The skip link floats at the top of the page over the same
  // dark header bar, so it needs an amber ring there too (its own amber fill is beside the gap, not under the ring).
  // Both are read against the surface behind the ring, not the element's own fill.
  browserTest("the Install button in the dark header and the skip link over the page each keep a ring you can see", async (browser) => {
    const page = await newPage(browser, 1667, 1100);
    try {
      await visit(page, "/");
      const rings = await page.evaluate(() => {
        const win = window as unknown as RingWindow;
        const install = document.querySelector(".top nav a.btn") as HTMLElement;
        const skip = document.querySelector("a.skip") as HTMLElement;
        install.focus();
        const installRing = win.ringOf(install);
        skip.focus();
        const skipRing = win.ringOf(skip);
        return {
          install: { ratio: installRing.ratio, colour: installRing.colour, drawn: installRing.drawn },
          skip: { ratio: skipRing.ratio, colour: skipRing.colour, drawn: skipRing.drawn },
        };
      });
      // Both are at least 3:1 against the surface the ring is drawn on.
      expect(rings.install.ratio, `install ${JSON.stringify(rings.install)}`).toBeGreaterThanOrEqual(3);
      expect(rings.skip.ratio, `skip ${JSON.stringify(rings.skip)}`).toBeGreaterThanOrEqual(3);
      // Both rings are really drawn.
      expect(rings.install.drawn, "install ring is drawn").toBe(true);
      expect(rings.skip.drawn, "skip ring is drawn").toBe(true);
      // Both sit over the dark header bar, so both rings are amber (not ink).
      expect(rings.install.colour.r).toBeGreaterThan(200);
      expect(rings.install.colour.b).toBeLessThan(150);
      expect(rings.skip.colour.r).toBeGreaterThan(200);
      expect(rings.skip.colour.b).toBeLessThan(150);
    } finally {
      await page.close();
    }
  }, 60_000);
});

describeInBrowsers("The guide list stays inside the window and in reach (BOS-3781)", (browserTest) => {
  browserTest("a tall list scrolls in the window, stays a nav landmark, and its scroller can be reached and scrolled by keyboard", async (browser) => {
    const page = await newPage(browser, 1667, 1100);
    try {
      await visit(page, "/guides/");
      const nav = await page.evaluate(() => {
        const el = document.querySelector(".g-nav") as HTMLElement | null;
        if (!el) return null;
        const box = el.getBoundingClientRect();
        const inner = el.querySelector(".g-scroll") as HTMLElement | null;
        const ics = inner ? getComputedStyle(inner) : null;
        return {
          role: el.getAttribute("role"),
          navLabel: el.getAttribute("aria-label") || "",
          tabindex: el.getAttribute("tabindex"),
          label: el.getAttribute("aria-label") || "",
          innerTabindex: inner ? inner.getAttribute("tabindex") : null,
          innerRole: inner ? inner.getAttribute("role") : null,
          innerLabel: inner ? inner.getAttribute("aria-label") || "" : "",
          top: box.top,
          bottom: box.bottom,
          clientHeight: el.clientHeight,
          scrollHeight: el.scrollHeight,
          overflowY: getComputedStyle(el).overflowY,
          innerDisplay: ics?.display ?? "",
          innerMax: ics?.maxHeight ?? "",
          innerOverflow: ics?.overflowY ?? "",
          innerScroll: inner?.scrollHeight ?? 0,
          innerClient: inner?.clientHeight ?? 0,
          // Drawn: the scroller really has a box on screen, so Tab reaches something a user can see.
          innerBox: inner ? { width: inner.getBoundingClientRect().width, height: inner.getBoundingClientRect().height } : null,
          viewport: window.innerHeight,
        };
      });
      expect(nav, "the guide list is on the page").not.toBeNull();
      expect(nav!.innerBox, "the scroller draws a box").not.toBeNull();
      expect(nav!.innerBox!.width).toBeGreaterThan(0);
      expect(nav!.innerBox!.height).toBeGreaterThan(0);
      // The list scrolls inside itself: its links are taller than the box it is given, so the last of them is reached
      // by scrolling it, not by moving the whole page (the fault: it was 1795px tall beside an 1100px window).
      expect(nav!.innerScroll, `nav box ${JSON.stringify(nav)}`).toBeGreaterThan(nav!.innerClient);
      expect(nav!.innerOverflow === "auto" || nav!.innerOverflow === "scroll", `overflow ${nav!.innerOverflow}`).toBe(true);
      // The box it scrolls in fits a window: the inner element is capped at the window's height less its sticky offset.
      expect(nav!.innerMax, `max-height ${nav!.innerMax}`).not.toBe("none");
      // Inside the window: the last guide-list link is on screen after Tab reaches it (criterion: at 1667x1100 its
      // box is inside the window). Reach it the way a keyboard user does: focus the scroller, then Tab through its
      // links (a programmatic .focus() does not scroll a nested scroller in WebKit, but a real Tab does, and that is
      // what the criterion is about). Stop when the last link is the active element, then measure its drawn box.
      await page.evaluate(() => (document.querySelector(".g-nav .g-scroll") as HTMLElement).focus());
      const linkCount = await page.evaluate(() => (document.querySelector(".g-nav .g-scroll") as HTMLElement).querySelectorAll("a").length);
      for (let i = 0; i < linkCount + 2; i++) {
        const onLast = await page.evaluate(() => {
          const a = document.activeElement as HTMLElement | null;
          const links = [...(document.querySelector(".g-nav .g-scroll") as HTMLElement).querySelectorAll("a")];
          return Boolean(a && links.length && a === links[links.length - 1]);
        });
        if (onLast) break;
        await page.keyboard.press("Tab");
      }
      const lastLinkSeen = await page.evaluate(() => {
        const inner = document.querySelector(".g-nav .g-scroll") as HTMLElement;
        const links = inner.querySelectorAll("a");
        const last = links[links.length - 1] as HTMLElement;
        const box = last.getBoundingClientRect();
        return { top: box.top, bottom: box.bottom, height: box.height, focused: document.activeElement === last, viewport: window.innerHeight };
      });
      // Tabbing to the last link scrolls the list box to it: it must then be focused and inside the window (not below
      // the fold).
      expect(lastLinkSeen.focused, "Tab reached the last guide link").toBe(true);
      expect(lastLinkSeen.top).toBeGreaterThanOrEqual(0);
      expect(lastLinkSeen.bottom, `last link box ${JSON.stringify(lastLinkSeen)}`).toBeLessThanOrEqual(lastLinkSeen.viewport + 1);
      // Stays a navigation landmark (Rex, round 3): role="region" had replaced it, so screen-reader users lost the
      // guide list from their landmarks. The extra tab stop went too: no empty stop before "All guides".
      expect(nav!.role, "role on .g-nav").toBeNull();
      expect(nav!.navLabel.length, "the nav is named").toBeGreaterThan(0);
      expect(nav!.tabindex, "no empty tab stop on the nav").toBeNull();
      // The box that actually scrolls (.g-scroll) is the named, focusable region, like .g-table on a phone.
      expect(nav!.innerTabindex, "the scroller is reachable by Tab").toBe("0");
      expect(nav!.innerRole).toBe("region");
      expect(nav!.innerLabel.length, "the scroller is named").toBeGreaterThan(0);
    } finally {
      await page.close();
    }
  }, 60_000);

  browserTest("at 390 px the 'All guides' summary is the only Tab stop before the first guide link", async (browser) => {
    const page = await newPage(browser, 390, 800);
    try {
      await visit(page, "/guides/");
      // On a phone the list folds behind "All guides" (menu.js removes `open`). While closed, the list must add exactly
      // one stop: the summary. A closed <details> hides its inner scroll box, and the <details> itself must not be a
      // stop (that was the fault: tabindex on the details gave a stop, then the summary, before any link).
      const closed = await page.evaluate(() => (document.querySelector(".g-nav .g-toggle") as HTMLDetailsElement).open);
      expect(closed, "the list is folded on a phone").toBe(false);
      // Tab from the top of the page and record every stop inside the guide list (the .g-nav).
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      const navStops: string[] = [];
      for (let i = 0; i < 40; i++) {
        await page.keyboard.press("Tab");
        const stop = await page.evaluate(() => {
          const a = document.activeElement as HTMLElement | null;
          const inNav = Boolean(a && a.closest(".g-nav"));
          const cls = a?.getAttribute("class") || "";
          return { inNav, text: `${a?.tagName ?? "NONE"}${cls ? "." + cls.split(/\s+/).join(".") : ""}` };
        });
        if (!stop.inNav) {
          if (navStops.length) break;
          continue;
        }
        navStops.push(stop.text);
        if (navStops.length > 5) break;
      }
      // The only stop the folded list adds is the "All guides" summary: no DETAILS stop, no scroll box, no link.
      expect(navStops, `folded list stops: ${JSON.stringify(navStops)}`).toEqual(["SUMMARY"]);

      // Opened, the scroll box is the one extra stop (the scroller, like .g-table); after it the first guide link.
      await page.evaluate(() => {
        const details = document.querySelector(".g-nav .g-toggle") as HTMLDetailsElement;
        details.open = true;
        (document.activeElement as HTMLElement | null)?.blur();
        (document.querySelector(".g-nav .g-toggle summary") as HTMLElement).focus();
      });
      const stops: string[] = [];
      for (let i = 0; i < 5; i++) {
        await page.keyboard.press("Tab");
        const s = await page.evaluate(() => {
          const a = document.activeElement as HTMLElement | null;
          return `${a?.tagName ?? "NONE"}${a?.getAttribute("class") ? "." + (a.getAttribute("class") as string).split(/\s+/).join(".") : ""}`;
        });
        stops.push(s);
        if (s === "A") break;
      }
      // The first guide link follows the scroll box (the only in-list stop the open list adds).
      expect(stops, `stops after the summary: ${JSON.stringify(stops)}`).toEqual(["DIV.g-scroll", "A"]);
    } finally {
      await page.close();
    }
  }, 60_000);
});

describeInBrowsers("The phone menu reads in order and closes when focus leaves it (BOS-3781)", (browserTest) => {
  browserTest("Enter on Menu then Tab lands on the first link; Tab through the links reaches the page and closes the menu", async (browser) => {
    const page = await newPage(browser, 390, 800);
    try {
      await visit(page, "/");
      const toButton = await page.evaluate(() => {
        const btn = document.querySelector(".menu") as HTMLElement;
        const nav = document.querySelector(".top nav") as HTMLElement;
        return {
          buttonFirst: Boolean(btn.compareDocumentPosition(nav) & Node.DOCUMENT_POSITION_FOLLOWING),
          visible: getComputedStyle(btn).display !== "none",
          linkCount: nav.querySelectorAll("a").length,
        };
      });
      expect(toButton.buttonFirst).toBe(true);
      expect(toButton.visible).toBe(true);
      // Focus the button and press Enter, then Tab once: focus must be on the first menu link.
      await page.evaluate(() => (document.querySelector(".menu") as HTMLElement).focus());
      await page.keyboard.press("Enter");
      expect(await page.evaluate(() => document.querySelector(".menu")!.getAttribute("aria-expanded"))).toBe("true");
      await page.keyboard.press("Tab");
      const first = await page.evaluate(() => {
        const active = document.activeElement as HTMLElement;
        const firstLink = document.querySelector("#main-menu a") as HTMLElement;
        return { inMenu: Boolean(active.closest("#main-menu")), isFirst: active === firstLink };
      });
      expect(first.inMenu).toBe(true);
      expect(first.isFirst).toBe(true);
      // Tab through the links; one Tab past the last closes the menu and focus carries on into the page content.
      for (let i = 0; i < toButton.linkCount; i++) await page.keyboard.press("Tab");
      const after = await page.evaluate(() => {
        const active = document.activeElement as HTMLElement;
        return {
          expanded: document.querySelector(".menu")!.getAttribute("aria-expanded"),
          inMenu: Boolean(active.closest("#main-menu")),
          inPage: Boolean(active.closest("main")),
        };
      });
      expect(after.expanded).toBe("false");
      expect(after.inMenu).toBe(false);
      expect(after.inPage).toBe(true);
    } finally {
      await page.close();
    }
  }, 60_000);

  browserTest("Escape closes the menu and returns focus to the button", async (browser) => {
    const page = await newPage(browser, 390, 800);
    try {
      await visit(page, "/");
      await page.evaluate(() => (document.querySelector(".menu") as HTMLElement).focus());
      await page.keyboard.press("Enter");
      await page.keyboard.press("Tab");
      await page.keyboard.press("Escape");
      const state = await page.evaluate(() => ({
        expanded: document.querySelector(".menu")!.getAttribute("aria-expanded"),
        onButton: document.activeElement === document.querySelector(".menu"),
      }));
      expect(state.expanded).toBe("false");
      expect(state.onButton).toBe(true);
    } finally {
      await page.close();
    }
  }, 60_000);

  browserTest("moving focus out of the open menu closes it", async (browser) => {
    const page = await newPage(browser, 390, 800);
    try {
      await visit(page, "/");
      await page.evaluate(() => (document.querySelector(".menu") as HTMLElement).focus());
      await page.keyboard.press("Enter");
      expect(await page.evaluate(() => document.querySelector(".menu")!.getAttribute("aria-expanded"))).toBe("true");
      const closed = await page.evaluate(() => {
        const main = document.getElementById("main") as HTMLElement;
        main.focus();
        return document.querySelector(".menu")!.getAttribute("aria-expanded");
      });
      expect(closed).toBe("false");
    } finally {
      await page.close();
    }
  }, 60_000);
});

afterAll(() => {
  server?.close();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});
