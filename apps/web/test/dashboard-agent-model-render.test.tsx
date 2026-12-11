import { mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import type { Company } from "../src/api";
import { DashAgents } from "../src/pages/Dashboard";

// BOS-3652: each Dashboard Agents card shows the model its agent is set to run on now, as a small muted line
// under the name. This is a rendering check: the real DashAgents component and the real styles.css run in
// headless Chromium at a 390px phone, a 724px tablet, a 1440px desktop and the owner's 1667x724 touch foldable.
// A long model name must stay cut inside the card's padding edge, never run past it or scroll the page sideways.
// The no-model agent shows no line at all. With BOSSMAN_SCRATCH set it saves before/after shots at 724 and 1440.
// Skipped, not failed, where no browser is installed.

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

type Page = {
  setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>;
  addStyleTag: (opts: { content: string }) => Promise<unknown>;
  evaluate: <T>(fn: () => T) => Promise<T>;
  screenshot: (opts: { path: string; fullPage?: boolean }) => Promise<unknown>;
  close: () => Promise<void>;
};
type Browser = {
  newPage: (opts?: { viewport?: { width: number; height: number }; deviceScaleFactor?: number; hasTouch?: boolean; isMobile?: boolean }) => Promise<Page>;
  close: () => Promise<void>;
};

async function launch(): Promise<Browser | null> {
  let chromium: { launch: (opts?: { executablePath?: string; args?: string[] }) => Promise<Browser> };
  try {
    chromium = createRequire(import.meta.url)("playwright").chromium;
  } catch {
    return null;
  }
  const args = ["--no-sandbox", "--disable-dev-shm-usage"];
  for (const executablePath of ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", undefined]) {
    try {
      return await chromium.launch(executablePath ? { executablePath, args } : { args });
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

const LONG = "ollama-cloud/kimi-k3.1-pro-a-very-long-model-name-2026-edition";
const agents = [
  { id: "a1", name: "Dylan - Background Developer", role: "worker" as const, paused: false, duty: null, model: LONG, agentKind: "opencode", provider: "ollama", funding: "Ollama Cloud", run: null },
  { id: "a2", name: "Scout", role: "manager" as const, paused: false, duty: null, model: "Opus 5.5", agentKind: "claude", provider: "anthropic", funding: "Claude Max", run: null },
  { id: "a3", name: "No Model Yet", role: "worker" as const, paused: false, duty: null, model: null, agentKind: "claude", provider: null, funding: null, run: null },
  { id: "a4", name: "Infinite", role: "worker" as const, paused: true, duty: null, model: "hf/infinite:small:vision", agentKind: "opencode", provider: "synthetic", funding: "Synthetic Big", run: null },
];
const company = { id: "c1", name: "Boss Man Co", paused: false, agents } as unknown as Company;
const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main"><section aria-labelledby="dash-agents"><h2 id="dash-agents" class="section-label">Agents</h2>${renderToStaticMarkup(<DashAgents agents={agents} company={company} />)}</section></main></body></html>`;

type LineReading = {
  hasLine: boolean;
  text: string;
  title: string;
  lineRight: number;
  innerRight: number;
  overflowPx: number;
  textOverflow: string;
  whiteSpace: string;
};
type Reading = { overflow: number; cards: LineReading[] };

const read = (): Reading => {
  const cards = Array.from(document.querySelectorAll(".dash-agent")).map((el) => {
    const card = el as HTMLElement;
    const cs = getComputedStyle(card);
    const box = card.getBoundingClientRect();
    // The card's inner edge: its border sits outside the padding, so the padding's right edge is the limit.
    const innerRight = box.right - parseFloat(cs.borderRightWidth) - parseFloat(cs.paddingRight);
    const line = card.querySelector(".agent-model") as HTMLElement | null;
    if (!line) return { hasLine: false, text: "", title: "", lineRight: 0, innerRight, overflowPx: 0, textOverflow: "", whiteSpace: "" };
    const ls = getComputedStyle(line);
    return {
      hasLine: true,
      text: line.textContent ?? "",
      title: line.getAttribute("title") ?? "",
      lineRight: line.getBoundingClientRect().right,
      innerRight,
      overflowPx: line.scrollWidth - line.clientWidth,
      textOverflow: ls.textOverflow,
      whiteSpace: ls.whiteSpace,
    };
  });
  return { overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth, cards };
};

const devices = [
  { name: "phone-390", width: 390, height: 844, ratio: 2, touch: true },
  { name: "tablet-724", width: 724, height: 1024, ratio: 2, touch: true },
  { name: "desktop-1440", width: 1440, height: 900, ratio: 1, touch: false },
  { name: "foldable-1667x724", width: 1667, height: 724, ratio: 3, touch: true },
];

describe.skipIf(!browser)("Dashboard Agents cards show the current model inside the card (BOS-3652)", () => {
  for (const d of devices) {
    it(`${d.name} (${d.width}px): the model line stays inside the card and a long name is cut with an ellipsis`, async () => {
      const page = await browser!.newPage({ viewport: { width: d.width, height: d.height }, deviceScaleFactor: d.ratio, hasTouch: d.touch, isMobile: d.touch });
      try {
        await page.setContent(html, { waitUntil: "load" });
        const got = await page.evaluate(read);
        expect(got.overflow, `${d.name}: the page scrolls sideways`).toBeLessThanOrEqual(0);
        expect(got.cards).toHaveLength(agents.length);
        // The agent with no model shows no line at all; the other three each show theirs.
        expect(got.cards.map((c) => c.hasLine)).toEqual([true, true, false, true]);
        for (const card of got.cards.filter((c) => c.hasLine)) {
          expect(card.text, `${d.name}: the line does not say undefined`).not.toMatch(/undefined|null/);
          expect(card.lineRight, `${d.name}: "${card.text}" runs past the card's inner edge`).toBeLessThanOrEqual(card.innerRight + 0.5);
          expect(card.textOverflow).toBe("ellipsis");
          expect(card.whiteSpace).toBe("nowrap");
        }
        // The long name is really longer than its line, so the ellipsis is doing the work, not a short name.
        expect(got.cards[0]!.overflowPx, `${d.name}: the long model name is cut`).toBeGreaterThan(0);
        // The full setup (model, provider, paid from) is in the title for hover/long-press.
        expect(got.cards[0]!.title).toContain(LONG);
        expect(got.cards[0]!.title).toContain("Ollama");
        expect(got.cards[0]!.title).toContain("paid from Ollama Cloud");
        expect(got.cards[1]!.title).toContain("Opus 5.5");
        expect(got.cards[1]!.title).toContain("Claude Max");
        if (scratch && (d.name === "tablet-724" || d.name === "desktop-1440")) {
          mkdirSync(scratch, { recursive: true });
          // "Before" is the same card before this ticket: the model line hidden, so the shots sit side by side.
          await page.addStyleTag({ content: ".dash-agent .agent-model { display: none !important; }" });
          await page.screenshot({ path: path.join(scratch, `bos-3652-before-${d.name}.png`), fullPage: true });
          await page.setContent(html, { waitUntil: "load" });
          await page.screenshot({ path: path.join(scratch, `bos-3652-after-${d.name}.png`), fullPage: true });
        }
      } finally {
        await page.close();
      }
    });
  }
});
