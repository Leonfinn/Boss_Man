// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createRequire } from "node:module";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import type { Company } from "../src/api";
import { Sidebar } from "../src/components/Sidebar";
import { contentEdgeProblems } from "./content-edge";

// BOS-3864: the create-company form used to be a tiny text box cut off to "Compa" beside a Create button, with nothing
// saying it was the new company's name. This renders the real Sidebar component in jsdom to open its create form,
// then puts that real markup and the real styles.css in a headless browser. It measures that the name field is a
// labelled full-width box, the four purpose cards are shown, every card/legend/button stays inside the switcher panel
// (no overflow or overlap) at desktop, short-window and phone sizes, and the panel scrolls so Create is reachable on a
// short window. Screenshots go to BOSSMAN_SCRATCH. Runs Chromium, or WebKit when PLAYWRIGHT_WEBKIT=1 (the way the
// other Safari-engine checks run). Skipped with no browser or no Vite/jsdom setup.

const css = readFileSync(resolve(process.cwd(), "src/styles.css"), "utf8");

type Page = {
  setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>;
  evaluate: <T, A>(fn: (arg: A) => T, arg?: A) => Promise<T>;
  screenshot: (opts: { path: string }) => Promise<unknown>;
  close: () => Promise<void>;
};
type Browser = {
  newPage: (opts?: { viewport?: { width: number; height: number }; deviceScaleFactor?: number; hasTouch?: boolean; isMobile?: boolean }) => Promise<Page>;
  close: () => Promise<void>;
};

async function launch(): Promise<Browser | null> {
  let pw: {
    chromium: { launch: (opts?: { executablePath?: string }) => Promise<Browser> };
    webkit: { launch: () => Promise<Browser> };
  };
  try {
    pw = createRequire(import.meta.url)("playwright");
  } catch {
    return null;
  }
  if (process.env.PLAYWRIGHT_WEBKIT === "1") {
    try {
      return await pw.webkit.launch();
    } catch {
      return null;
    }
  }
  for (const executablePath of ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", undefined]) {
    try {
      return await pw.chromium.launch(executablePath ? { executablePath } : {});
    } catch {
      // try the next one
    }
  }
  return null;
}

const browser = await launch();
afterAll(async () => {
  await browser?.close();
});

const scratch = process.env.BOSSMAN_SCRATCH;
const company: Company = { id: "c1", name: "Fernleaf Studio", mission: null, paused: false, agents: [], projects: [] };
const noop = () => {};

let sidebarHtml = "";
beforeAll(() => {
  // The real Sidebar component, with its company switcher open and the create form showing. No hand-copied markup.
  const r = render(
    <Sidebar
      active="chat"
      companies={[company]}
      current={company}
      decisions={[]}
      unread={0}
      feedback={0}
      mergeWaiting={0}
      mergeStuck={0}
      collapsed={false}
      narrow={false}
      onToggleCollapsed={noop}
      onPickCompany={noop}
      onCreateCompany={async () => {}}
      onLogout={noop}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: /Switch company/ }));
  fireEvent.click(screen.getByRole("button", { name: "+ New company" }));
  sidebarHtml = r.container.innerHTML;
  r.unmount();
});

const html = (extraCss = "") => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}${extraCss}</style></head><body><div class="app">${sidebarHtml}<main><div class="chat-page">chat</div></main></div></body></html>`;

const measure = () => {
  const menu = document.querySelector(".switcher-menu") as HTMLElement;
  const menuBox = menu.getBoundingClientRect();
  const menuStyle = getComputedStyle(menu);
  const innerLeft = menuBox.left + parseFloat(menuStyle.borderLeftWidth) + parseFloat(menuStyle.paddingLeft);
  const innerRight = menuBox.right - parseFloat(menuStyle.borderRightWidth) - parseFloat(menuStyle.paddingRight);
  const form = menu.querySelector("form.switcher-new") as HTMLElement;
  const input = menu.querySelector("input#new-company") as HTMLInputElement;
  const label = menu.querySelector("label[for='new-company']") as HTMLElement;
  const legend = menu.querySelector(".switcher-new-purpose legend") as HTMLElement;
  const cards = [...menu.querySelectorAll(".switcher-purpose")] as HTMLElement[];
  const buttons = [...menu.querySelectorAll("button")] as HTMLElement[];
  const radios = menu.querySelectorAll("input[type='radio'][name='new-company-purpose']");
  const formBox = form.getBoundingClientRect();
  const formStyle = getComputedStyle(form);
  const contentWidth = formBox.width - parseFloat(formStyle.paddingLeft) - parseFloat(formStyle.paddingRight);
  const outside = (el: HTMLElement) => {
    const b = el.getBoundingClientRect();
    return b.width > 0 && (b.left < innerLeft - 0.5 || b.right > innerRight + 0.5);
  };
  const boxes = [legend, ...cards].map((el) => el.getBoundingClientRect());
  const overlaps = boxes.some((a, i) => boxes.some((b, j) => j > i && !(a.right <= b.left + 0.5 || b.right <= a.left + 0.5 || a.bottom <= b.top + 0.5 || b.bottom <= a.top + 0.5)));
  const action = menu.querySelector(".switcher-new-actions button[type='submit']") as HTMLElement;
  menu.scrollTop = menu.scrollHeight;
  const afterScroll = action.getBoundingClientRect();
  const createReachable = afterScroll.top >= menuBox.top - 1 && afterScroll.bottom <= menuBox.bottom + 1;
  return {
    inputWidth: input.getBoundingClientRect().width,
    contentWidth,
    labelText: (label.textContent ?? "").trim(),
    legendText: (legend.textContent ?? "").trim(),
    radioCount: radios.length,
    cardsInside: cards.every((c) => !outside(c)),
    legendInside: !outside(legend),
    buttonsInside: buttons.every((b) => !outside(b)),
    overlaps,
    menuOverflow: menu.scrollWidth - menu.clientWidth,
    pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    menuBottom: menuBox.bottom,
    viewportHeight: window.innerHeight,
    overflowY: menuStyle.overflowY,
    createReachable,
  };
};

// The owner's Safari window, the Brave foldable at its 724px viewport, a short laptop window and a 390px phone.
const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "laptop-short-1000x600", viewport: { width: 1000, height: 600 }, deviceScaleFactor: 1 },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("the create-company form fits and works in its switcher panel (BOS-3864)", () => {
  for (const d of devices) {
    it(`${d.name}: real Sidebar create form fits inside the panel with no overlap and Create is reachable`, async () => {
      const p = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await p.setContent(html(), { waitUntil: "load" });
        const m = await p.evaluate(measure);
        if (scratch) await p.screenshot({ path: `${scratch}/new-company-form-${d.name}.png` });
        expect(m.labelText).toBe("New company name");
        expect(m.legendText).toContain("What is it for?");
        expect(m.legendText).toContain("(optional");
        expect(m.radioCount).toBe(4);
        // A full-width field: it fills the form's content width (not the old cut-off "Compa").
        expect(m.inputWidth).toBeGreaterThan(0);
        expect(m.inputWidth).toBeGreaterThanOrEqual(m.contentWidth - 1);
        expect(m.inputWidth).toBeGreaterThan(120);
        // Every card, the long question and every button stay inside the panel, with no horizontal overflow or overlap.
        expect(m.cardsInside).toBe(true);
        expect(m.legendInside).toBe(true);
        expect(m.buttonsInside).toBe(true);
        expect(m.overlaps).toBe(false);
        expect(m.menuOverflow).toBeLessThanOrEqual(1);
        expect(m.pageOverflow).toBeLessThanOrEqual(1);
        // On a short window the panel stays inside the viewport and scrolls to reach Create.
        expect(m.menuBottom).toBeLessThanOrEqual(m.viewportHeight + 1);
        expect(m.overflowY).toBe("auto");
        expect(m.createReachable).toBe(true);
        // Text stays inside the panel's and each card's padding, not just their borders.
        expect(await p.evaluate(contentEdgeProblems, { boxSelector: ".switcher-menu" })).toEqual([]);
        expect(await p.evaluate(contentEdgeProblems, { boxSelector: ".switcher-purpose" })).toEqual([]);
      } finally {
        await p.close();
      }
    });
  }

  // BOS-4648: a wider fallback font must not push the card labels past the panel or card content edges.
  it("wider card labels still stay inside the panel and their cards (BOS-4648)", async () => {
    const p = await browser!.newPage({ viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 });
    try {
      await p.setContent(html(".switcher-purpose strong { font-size: 17px; }"), { waitUntil: "load" });
      expect(await p.evaluate(contentEdgeProblems, { boxSelector: ".switcher-menu" })).toEqual([]);
      expect(await p.evaluate(contentEdgeProblems, { boxSelector: ".switcher-purpose" })).toEqual([]);
    } finally {
      await p.close();
    }
  });
});
