// @vitest-environment jsdom
// BOS-3536: Settings → Funding's "Work outside tickets, last 14 days" card, rendered to the designer's layout (BOS-3539,
// design/bos-3539-work-outside-tickets-funding-section-and-settings-page section 1). The owner asked to see what chat, the
// workflow report, the Scrum Master and other checks cost. This renders the real card from figures built by the real shared
// roll-up (workKindSpend), with the real styles.css, and reads it in a headless browser at the owner's devices and a phone
// width: each kind's row, "Not itemised" and the total are on screen and add up, Boss Man's own calls are counted apart from
// runs, the checks and chasers on tickets are a separate table, and nothing runs off the page (the phone stacks the rows).
// The funding-source picker is checked in jsdom: picking one source filters every row and the total. Skipped, not failed,
// where no browser is installed (the merge gate supplies one).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createRequire } from "node:module";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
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
// All spend in the window: the two groups here (a real company has ticket work on top).
const allSpend = rows.map((r) => ({ source: r.source, costMicros: r.costMicros }));
const to = new Date();
const from = new Date(to.getTime() - 14 * 24 * 60 * 60 * 1000);
const data = workKindSpend({ from: from.toISOString(), to: to.toISOString(), rows, totals: { outsideTickets: outside }, allSpend, sourceNames: { max: "Claude Max", synthetic: "Synthetic", router: "OpenRouter" } });

let html = "";
beforeAll(async () => {
  stubFetchByUrl({ "/api/companies/c1/work-kinds?*": data });
  const { render, cleanup } = await import("@testing-library/react");
  const { container, findByText } = render(<WorkOutsideTickets company={company} />);
  await findByText("Checks and chasers on tickets");
  html = container.innerHTML;
  cleanup();
  vi.unstubAllGlobals();
});
afterEach(async () => {
  (await import("@testing-library/react")).cleanup();
  vi.unstubAllGlobals();
});

describe("Funding: the funding-source picker (BOS-3536)", () => {
  it("filters every row and the total to the picked source, and Not itemised stays the leftover", async () => {
    stubFetchByUrl({ "/api/companies/c1/work-kinds?*": data });
    const { render, fireEvent, within } = await import("@testing-library/react");
    const r = render(<WorkOutsideTickets company={company} />);
    const select = (await r.findByLabelText("Funding source")) as HTMLSelectElement;
    expect([...select.options].map((o) => o.text)).toEqual(["All funding sources", "Claude Max", "OpenRouter", "Synthetic"]);
    fireEvent.change(select, { target: { value: "synthetic" } });
    const table = within(r.getByTestId("work-kinds-outside"));
    expect(table.getByTestId("work-kinds-outside-total").textContent).toContain("$5.95");
    expect(table.getByTestId("work-kinds-outside-not-itemised").textContent).toContain("$0.00");
    expect(table.queryByTestId("work-kinds-outside-kind-chat")).toBeNull();
    expect(table.getByTestId("work-kinds-outside-kind-stuck_watch").textContent).toContain("220");
  });

  it("links to Settings → Work outside tickets, with the always-on note", async () => {
    stubFetchByUrl({ "/api/companies/c1/work-kinds?*": data });
    const { render } = await import("@testing-library/react");
    const r = render(<WorkOutsideTickets company={company} />);
    await r.findByText("Checks and chasers on tickets");
    const link = r.getByRole("link", { name: "Turn any of these down in Settings → Work outside tickets" });
    expect(link.getAttribute("href")).toBe("#/settings/c1/work-outside");
    expect(r.getByTestId("work-kinds-settings-link").textContent).toContain("(chat with you is always on)");
  });

  // Rod's review of b81c79b5: the line said "Nothing spent" for re-checks and old cards, right above the table with their cost.
  it("the nothing-spent line leaves out a kind that spent on tickets, for the picked source only", async () => {
    stubFetchByUrl({ "/api/companies/c1/work-kinds?*": data });
    const { render, fireEvent } = await import("@testing-library/react");
    const r = render(<WorkOutsideTickets company={company} />);
    const select = await r.findByLabelText("Funding source");
    const line = () => r.getByTestId("work-kinds-zero").textContent ?? "";
    expect(line()).toMatch(/^Nothing spent outside tickets in these 14 days: /);
    expect(line()).toContain("Merge queue alerts");
    expect(line()).not.toContain("Re-checks and watches");
    expect(line()).not.toContain("Old cards re-read");
    // On Synthetic only the old cards were re-read: the booked re-checks ran on Claude Max.
    fireEvent.change(select, { target: { value: "synthetic" } });
    expect(line()).toContain("Re-checks and watches");
    expect(line()).not.toContain("Old cards re-read");
  });

  // The Writer's reading (BOS-5173): with one source picked the page said "of all spend" and "nothing spent on chat", when
  // chat had cost $261.02 on another source.
  it("says the figures are the picked source's own, and all spend otherwise", async () => {
    stubFetchByUrl({ "/api/companies/c1/work-kinds?*": data });
    const { render, fireEvent } = await import("@testing-library/react");
    const r = render(<WorkOutsideTickets company={company} />);
    const select = await r.findByLabelText("Funding source");
    const intro = () => (r.getByTestId("work-kinds-intro").textContent ?? "").replace(/\s+/g, " ").trim();
    const shareHeads = () => r.getAllByRole("columnheader").map((h) => h.textContent).filter((t) => t?.startsWith("Share"));
    const tail = "on work that belongs to no ticket, such as chat with you, alerts, wiki upkeep and reports.";
    const prices = "Costs are estimates at list prices, not a bill: on a subscription they show allowance used, not money paid.";
    expect(intro()).toBe(`Boss Man spent $700.49 ${tail} That is 45% of all spend in these 14 days. ${prices}`);
    expect(shareHeads()).toEqual(["Share of all spend", "Share of all spend"]);
    fireEvent.change(select, { target: { value: "synthetic" } });
    expect(intro()).toBe(`For the funding source picked below, Boss Man spent $5.95 ${tail} That is 2.0% of its spend in these 14 days. ${prices}`);
    expect(shareHeads()).toEqual(["Share of this source's spend", "Share of this source's spend"]);
    expect(r.getByTestId("work-kinds-zero").textContent).toMatch(/^Nothing spent from this funding source outside tickets in these 14 days: Chat with you; /);
  });

  const show = async (rows: WorkSpendRow[], totals: WorkSpendRow[], spend: number) => {
    stubFetchByUrl({
      "/api/companies/c1/work-kinds?*": workKindSpend({ from: data.from, to: data.to, rows, totals: { outsideTickets: totals }, allSpend: [{ source: "max", costMicros: spend }], sourceNames: { max: "Claude Max" } }),
    });
    const { render } = await import("@testing-library/react");
    const r = render(<WorkOutsideTickets company={company} />);
    await r.findByText("Funding source: Claude Max.");
    const text = (id: string) => (r.getByTestId(id).textContent ?? "").replace(/\s+/g, " ").trim();
    const cells = (id: string) => [...r.getByTestId(id).querySelectorAll("td")].map((td) => td.textContent);
    return { text, cells };
  };

  it("never shows a small cost or share as zero, and a true zero as 0%", async () => {
    const tiny = [run("owner_chat", "max", 1, 4_000)];
    const { text, cells } = await show(tiny, tiny, 100_000_000);
    expect(cells("work-kinds-outside-kind-chat")).toEqual(["1", "under $0.01", "under 0.1%"]);
    expect(cells("work-kinds-outside-not-itemised")).toEqual(["0", "$0.00", "0%"]);
    expect(text("work-kinds-intro")).toContain("Boss Man spent under $0.01 on work");
    expect(text("work-kinds-intro")).toContain("That is under 0.1% of all spend in these 14 days.");
  });

  it("leaves the share sentence out when there is no spend to take a share of", async () => {
    const free = [run("owner_chat", "max", 2, 0)];
    const { text, cells } = await show(free, free, 0);
    expect(cells("work-kinds-outside-kind-chat")).toEqual(["2", "$0.00", "–"]);
    expect(text("work-kinds-intro")).toMatch(/^Boss Man spent \$0\.00 on work .* and reports\. Costs are estimates/);
  });

  it("says how much is not itemised, and when the kinds add up to more than the total", async () => {
    const some = [run("owner_chat", "max", 7, 7_000_000), run(null, "max", 3, 3_000_000)];
    const part = await show(some, some, 10_000_000);
    expect(part.text("work-kinds-outside")).toContain("$3.00 of the $10.00 is not itemised: Boss Man has no kind of work on record for it.");
    (await import("@testing-library/react")).cleanup();
    const over = await show([run("owner_chat", "max", 7, 7_000_000)], [run(null, "max", 7, 5_800_000)], 10_000_000);
    expect(over.text("work-kinds-outside")).toContain(
      "The kinds above add up to $1.20 more than the total, so some work may be counted twice. Reload the page. If this line stays, treat the figure for each kind as a rough guide.",
    );
  });

  it("shows the day-1 words and no table when nothing was spent", async () => {
    const none = workKindSpend({ from: data.from, to: data.to, rows: [], totals: { outsideTickets: [] }, sourceNames: {} });
    stubFetchByUrl({ "/api/companies/c1/work-kinds?*": none });
    const { render } = await import("@testing-library/react");
    const r = render(<WorkOutsideTickets company={company} />);
    await r.findByText("No work outside tickets in these 14 days.");
    expect(r.queryByRole("table")).toBeNull();
  });

  it("reads right with one of everything: one call, and one funding source that was never recorded", async () => {
    const one: WorkSpendRow[] = [{ what: "call", reason: "wiki_embeddings", onTicket: false, source: null, runs: 1, costMicros: 10_000 }];
    stubFetchByUrl({ "/api/companies/c1/work-kinds?*": workKindSpend({ from: data.from, to: data.to, rows: one, totals: { outsideTickets: one }, sourceNames: {} }) });
    const { render } = await import("@testing-library/react");
    const r = render(<WorkOutsideTickets company={company} />);
    await r.findByText("Funding source: Not recorded.");
    expect(r.queryByLabelText("Funding source")).toBeNull();
    expect(r.getByTestId("work-kinds-outside-kind-meaning_search").querySelector("td")!.textContent).toBe("1 call");
  });

  // The quick check of 4f6267b8: a reply of another shape threw in render and took the whole Funding page down.
  it("shows the couldn't-load line, not a crash, when the reply has another shape", async () => {
    stubFetchByUrl({ "/api/companies/c1/work-kinds?*": { sources: [] } });
    const { render } = await import("@testing-library/react");
    const r = render(<WorkOutsideTickets company={company} />);
    expect((await r.findByRole("alert")).textContent).toContain("Couldn't load the figures for work outside tickets");
    expect(r.queryByRole("table")).toBeNull();
  });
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
    const t = document.querySelector(`[data-testid=${id}]`) as HTMLElement;
    const wrap = t.getBoundingClientRect();
    return {
      rows: [...t.querySelectorAll("tbody tr")].map((tr) => ({
        head: ((tr.querySelector("th") as HTMLElement).firstChild?.textContent ?? "").trim(),
        // Runs, Cost, Share: the cell's own text (on a phone a ::before label is drawn beside it, not part of the text).
        cells: [...tr.querySelectorAll("td")].map((td) => (td.textContent ?? "").trim()),
        bar: (tr.querySelector("[data-bar] > div") as HTMLElement | null)?.getBoundingClientRect().width ?? 0,
        // Every cell inside its row's box, so nothing runs off at any width.
        inside: [...tr.querySelectorAll("td, th")].every((c) => c.getBoundingClientRect().right <= wrap.right + 0.5),
        // The gap between the figures' text and the table's right border (they sat flush against it on a phone).
        gap: Math.min(
          ...[...tr.querySelectorAll("td")].map((td) => {
            const text = document.createRange();
            text.selectNodeContents(td);
            return wrap.right - text.getBoundingClientRect().right;
          }),
        ),
      })),
      inside: wrap.left >= main.left - 0.5 && wrap.right <= main.right + 0.5,
    };
  };
  return {
    left: box.left,
    right: box.right,
    mainLeft: main.left,
    mainRight: main.right,
    pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    zero: document.querySelector("[data-testid=work-kinds-zero]")?.textContent ?? "",
    outside: table("work-kinds-outside"),
    checks: table("work-kinds-checks"),
  };
};

const dollars = (cell: string) => Number(cell.replace(/[$,]/g, ""));

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
  { name: "phone-380", viewport: { width: 380, height: 800 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("Funding: work outside tickets, by kind (BOS-3536)", () => {
  for (const d of devices) {
    it(`${d.name}: shows each kind by cost, Not itemised and the total, with checks on tickets apart`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(doc(), { waitUntil: "load" });
        const got = await page.evaluate(read);
        const o = got.outside;
        // Most expensive first, then Not itemised, then the total.
        expect(o.rows.map((r) => r.head)).toEqual([
          "Chat with you",
          "Messages between agents",
          "Idle-team alerts",
          "Wiki upkeep",
          "Workflow report",
          "Stuck-work watch",
          "Search by meaning",
          "Not itemised",
          "Work outside tickets",
        ]);
        // Runs, cost, share of all spend ($1,570.35 in the window).
        expect(o.rows[0]!.cells).toEqual(["439", "$261.02", "17%"]);
        // The bars compare: chat's ($261.02) is the longest, the messages' ($177.22) about two thirds of it.
        expect(o.rows[1]!.bar / o.rows[0]!.bar).toBeCloseTo(177.22 / 261.02, 1);
        // Boss Man's own calls are counted in calls, and left out of the total's runs.
        expect(o.rows[6]!.cells[0]).toBe("812 calls");
        expect(o.rows.at(-1)!.cells).toEqual(["1,963", "$700.49", "45%"]);
        // The cost column adds up: the kinds plus Not itemised equal the total.
        const sum = o.rows.slice(0, -1).reduce((a, r) => a + dollars(r.cells[1]!), 0);
        expect(Math.round(sum * 100)).toBe(Math.round(dollars(o.rows.at(-1)!.cells[1]!) * 100));
        expect(got.zero).toContain("Cards and your answers");
        // Never "nothing spent" for a kind whose cost is in the table below.
        expect(got.zero).not.toMatch(/Re-checks and watches|Old cards re-read/);
        // The checks on tickets are their own table, not in the total above.
        expect(got.checks.rows.map((r) => r.head)).toEqual(["Re-checks an agent booked, and watches on a ticket", "Old cards re-read", "Checks and chasers on tickets"]);
        expect(got.checks.rows.at(-1)!.cells).toEqual(["2,615", "$869.86", "55%"]);
        for (const t of [o, got.checks]) {
          expect(t.inside).toBe(true);
          expect(t.rows.every((r) => r.inside)).toBe(true);
          expect(Math.min(...t.rows.map((r) => r.gap))).toBeGreaterThanOrEqual(12);
        }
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
