// @vitest-environment jsdom
// BOS-3536: Settings → Funding's "Work outside tickets" section, rendered. The owner asked to see what chat, the workflow
// report, the Scrum Master and other checks cost, per funding source. This renders the real section from figures built by the
// real shared roll-up (workKindSpend), with the real styles.css, and reads it in a headless browser at the owner's devices
// and a phone width: each kind's row, "Not itemised" and the total are on screen, the per-source cells add up to the total
// cell, the second group (checks and chasers on tickets) is apart, and the table never runs off the page. Skipped, not failed,
// where no browser is installed (the merge gate supplies one).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createRequire } from "node:module";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { workKindSpend, type WorkSpendRow } from "@boss-man/shared";
import type { Company } from "../src/api";
import { WorkOutsideTickets } from "../src/pages/Funding";
import { stubFetchByUrl } from "./stub-fetch";

const css = readFileSync(resolve(process.cwd(), "src/styles.css"), "utf8");
const company: Company = { id: "c1", name: "App Co", mission: null, paused: false, agents: [] };

const run = (reason: string | null, source: string | null, runs: number, costMicros: number, onTicket = false): WorkSpendRow => ({ what: "run", reason, onTicket, source, runs, costMicros });
const rows: WorkSpendRow[] = [
  run("owner_chat", "max", 439, 261_020_000),
  run("nudge", "max", 371, 177_220_000),
  run("idle agents", "max", 283, 119_950_000),
  run("wiki upkeep", "max", 584, 79_140_000),
  run("retro", "max", 63, 55_790_000),
  run("watchdog", "synthetic", 220, 5_950_000),
  run(null, "max", 3, 1_000_000),
  run("check due", "max", 1_475, 576_440_000, true),
  run("checking an old card", "synthetic", 1_140, 293_420_000, true),
  { what: "call", reason: "wiki_embeddings", onTicket: false, source: "router", runs: 812, costMicros: 420_000 },
];
const outside = rows.filter((r) => !r.onTicket);
const data = workKindSpend({ from: "2026-11-20T12:00:00.000Z", to: "2026-12-04T12:00:00.000Z", rows, totals: { outsideTickets: outside }, sourceNames: { max: "Claude Max", synthetic: "Synthetic", router: "OpenRouter" } });

let html = "";
beforeAll(async () => {
  stubFetchByUrl({ "/api/companies/c1/work-kinds?*": data });
  const { render, cleanup } = await import("@testing-library/react");
  const { container, findByText } = render(<WorkOutsideTickets company={company} />);
  await findByText("Total outside tickets");
  html = container.innerHTML;
  cleanup();
  vi.unstubAllGlobals();
});

type Page = {
  setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>;
  evaluate: <T, A>(fn: (arg: A) => T, arg?: A) => Promise<T>;
  screenshot: (opts: { path: string; fullPage?: boolean }) => Promise<unknown>;
  close: () => Promise<void>;
};
type Browser = {
  newPage: (opts?: { viewport?: { width: number; height: number }; deviceScaleFactor?: number; hasTouch?: boolean; isMobile?: boolean }) => Promise<Page>;
  close: () => Promise<void>;
};

async function launch(): Promise<Browser | null> {
  let chromium: { launch: (opts?: { executablePath?: string }) => Promise<Browser> };
  try {
    chromium = createRequire(import.meta.url)("playwright").chromium;
  } catch {
    return null;
  }
  for (const executablePath of ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", undefined]) {
    try {
      return await chromium.launch(executablePath ? { executablePath } : {});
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
const shotPath = (name: string) => (scratch ? resolve(scratch, `funding-work-kinds-${name}.png`) : null);

const doc = () => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}
body { margin: 0; } main { padding: 16px; }
</style></head><body><main class="main">${html}</main></body></html>`;

const read = () => {
  const section = document.querySelector("[data-testid=work-kinds]") as HTMLElement;
  const main = (section.closest("main") as HTMLElement).getBoundingClientRect();
  const box = section.getBoundingClientRect();
  const table = (id: string) => {
    const t = document.querySelector(`[data-testid=${id}]`) as HTMLElement | null;
    if (!t) return null;
    const wrap = t.getBoundingClientRect();
    const rowCells = (tr: Element) => [...tr.querySelectorAll("td")].map((td) => (td as HTMLElement).innerText);
    return {
      rows: [...t.querySelectorAll("tbody tr")].map((tr) => ({ id: tr.getAttribute("data-testid"), head: (tr.querySelector("th") as HTMLElement).innerText.split("\n")[0], cells: rowCells(tr) })),
      // The wrap may scroll sideways on a phone (table-wrap), but never pushes the page wider.
      inside: wrap.left >= main.left - 0.5 && wrap.right <= main.right + 0.5,
    };
  };
  const heads = [...document.querySelectorAll("[data-testid=work-kinds-outside] thead th")].map((th) => th.textContent);
  return { text: section.innerText, heads, left: box.left, right: box.right, mainLeft: main.left, mainRight: main.right, pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth, outside: table("work-kinds-outside"), checks: table("work-kinds-checks") };
};

const dollars = (cell: string) => Number(cell.split(" · ")[0]!.replace(/[$,]/g, ""));

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("Funding: work outside tickets, by kind (BOS-3536)", () => {
  for (const d of devices) {
    it(`${d.name}: shows each kind, Not itemised and the total per funding source, with checks on tickets apart`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(doc(), { waitUntil: "load" });
        const got = await page.evaluate(read);
        const o = got.outside!;
        expect(o.rows.map((r) => r.head)).toEqual([
          "Chat with the owner",
          "Colleagues asking each other",
          "Workflow report",
          "Wiki upkeep",
          "Idle-team and nothing-to-start alerts",
          "Stuck-work watch",
          "Boss Man itself: meaning search",
          "Not itemised",
          "Total outside tickets",
        ]);
        // Column heads are upper-cased by the stylesheet, so read their text as written.
        expect(got.heads).toEqual(["Kind of work", "Claude Max", "OpenRouter", "Synthetic", "Cost · runs"]);
        expect(o.rows.find((r) => r.head === "Chat with the owner")!.cells.at(-1)).toBe("$261.02 · 439");
        // Every column adds up: the kinds plus Not itemised equal the total row, per source and overall.
        const total = o.rows.at(-1)!;
        for (let i = 0; i < total.cells.length; i++) {
          const sum = o.rows.slice(0, -1).reduce((a, r) => a + (r.cells[i] === "–" ? 0 : dollars(r.cells[i]!)), 0);
          expect(Math.round(sum * 100), `column ${i}`).toBe(Math.round(dollars(total.cells[i]!) * 100));
        }
        expect(total.cells.at(-1)).toBe("$700.49 · 2,775");
        // The checks on tickets are their own table, not in the total above.
        expect(got.checks!.rows.map((r) => r.head)).toEqual(["Booked re-checks and watches", "Re-reading old cards", "Total checks and chasers"]);
        expect(got.checks!.rows.at(-1)!.cells.at(-1)).toBe("$869.86 · 2,615");
        expect(o.inside).toBe(true);
        expect(got.checks!.inside).toBe(true);
        expect(got.pageOverflow).toBeLessThanOrEqual(1);
        expect(got.left).toBeGreaterThanOrEqual(got.mainLeft - 0.5);
        expect(got.right).toBeLessThanOrEqual(got.mainRight + 0.5);
        const path = shotPath(d.name);
        if (path) await page.screenshot({ path, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
