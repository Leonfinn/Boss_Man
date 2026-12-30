import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { AgentChargeBeside, FundingField } from "../src/pages/Agents";
import { SourceCard } from "../src/pages/Funding";
import type { FundingStatus } from "../src/api";
import { contentEdgeProblems } from "./content-edge";

// BOS-3590: geometry check for the new wording lines. It renders the real FundingField, the real AgentChargeBeside
// line and the real SourceCard with the real styles.css in headless Chromium at the owner's device widths and a
// 390 px phone: the charge words for every account kind, a long agent name and many agents on a Funding card, and
// the "no price known" mark on a row. It asserts boxes do not overlap, text stays inside its padding and nothing
// scrolls sideways. Skipped, not failed, where no browser is installed.

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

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
const shotPath = (name: string) => (scratch ? path.join(scratch, `funding-charge-wording-${name}.png`) : null);

const source = (id: string, name: string, provider: string, kind: string) => ({ id, name, kind, provider, monthlyGrantMicros: null, fallbackRank: null });
const noop = () => {};
const field = (props: Parameters<typeof FundingField>[0]) => renderToStaticMarkup(<FundingField {...props} />);

const kinds = [
  ["subscription", "Fixed monthly plan (nothing extra per run)."],
  ["api_payg", "Pay as you go (each run is charged to this account)."],
  ["api_credit", "Pay as you go (each run is charged to this account)."],
  ["usage_credits", "Pay as you go (each run is charged to this account)."],
] as const;

const chargeFields = kinds
  .map(
    ([kind, words]) =>
      `<div class="field charge-field" data-kind="${kind}">${field({
        id: `charge-${kind}`,
        model: "",
        agentKind: "claude",
        value: "",
        onChange: noop,
        sources: [source(`s-${kind}`, `The owner’s long-named primary account for ${kind}`, "anthropic", kind)],
        lists: null,
      })}</div>`,
  )
  .join("");

const baseStatus = (over: Partial<FundingStatus>, s: FundingStatus["source"]): FundingStatus =>
  ({
    source: s,
    credit: null,
    quota: [],
    windowsSeen: [],
    forecasts: {},
    daily: [],
    byCompany: [],
    totalSpentMicros: 0,
    coverage: "boss_man_runs_only",
    whoUsedIt: { days: 7, totalTokens: { total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, totalMicros: 0, agents: [], projects: [], bossCalls: [] },
    ...over,
  }) as unknown as FundingStatus;

const longAgentName = "a".repeat(60);
const manyAgents = [
  { id: "a1", name: longAgentName, companyId: "c1", companyName: "Boss Man Co" },
  { id: "a2", name: "Rosalie - Background Developer", companyId: "c1", companyName: "Boss Man Co" },
  { id: "a3", name: "Geoffrey - Senior Developer working on a long task name", companyId: "c1", companyName: "Boss Man Co" },
  { id: "a4", name: "Zebedee - Infrastructure Engineer", companyId: "c1", companyName: "Boss Man Co" },
  { id: "a5", name: "Kit - Permissions Developer", companyId: "c2", companyName: "Holiday Co" },
  { id: "a6", name: "Penfold - Permissions Developer", companyId: "c1", companyName: "Boss Man Co" },
  { id: "a7", name: "Brains - Senior Architect", companyId: "c1", companyName: "Boss Man Co" },
  { id: "a8", name: "Soo - Writer", companyId: "c1", companyName: "Boss Man Co" },
];

const cards = [
  renderToStaticMarkup(
    <SourceCard
      s={baseStatus(
        { assignedAgents: manyAgents },
        source("o", "Ollama Cloud API", "ollama", "api_payg"),
      )}
    />,
  ),
  renderToStaticMarkup(
    <SourceCard
      s={baseStatus(
        { assignedAgents: manyAgents.slice(0, 2) },
        source("c", "Claude Max — the team’s long-named primary account for all the work", "anthropic", "subscription"),
      )}
    />,
  ),
  renderToStaticMarkup(<SourceCard s={baseStatus({ assignedAgents: [] }, source("e", "Empty Anthropic API", "anthropic", "api_payg"))} />),
].join("");

const rowLine = renderToStaticMarkup(
  <div className="card agent-card">
    <div className="muted agent-stats" id="row-priced">
      claude-opus-4-5 ·{" "}
      <AgentChargeBeside a={{ id: "r1", model: "claude-opus-4-5", funding: "Claude Max", fundingKind: "subscription", fundingProvider: "anthropic" }} /> · this month 1 run, 10 tokens
    </div>
    <div className="muted agent-stats" id="row-unpriced">
      synthetic/kimi-k3.1-pro ·{" "}
      <AgentChargeBeside a={{ id: "r2", model: "synthetic/kimi-k3.1-pro", funding: "Synthetic API", fundingKind: "api_payg", fundingProvider: "synthetic" }} /> · this month 0 runs, $0.00
    </div>
  </div>,
);

const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main"><div class="grid-cards">${cards}</div><div class="card"><div style="display:grid;gap:12px;grid-template-columns:repeat(auto-fit,minmax(180px,1fr))">${chargeFields}</div></div>${rowLine}</main></body></html>`;

const read = () => {
  const overlaps = (el: HTMLElement) => {
    const kids = [...el.children].map((c) => c.getBoundingClientRect()).filter((r) => r.width > 0 && r.height > 0);
    for (let i = 0; i < kids.length; i++)
      for (let j = i + 1; j < kids.length; j++) {
        const a = kids[i]!;
        const b = kids[j]!;
        if (a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5) return true;
      }
    return false;
  };
  const inside = (el: HTMLElement) => {
    const box = el.getBoundingClientRect();
    return [...el.querySelectorAll<HTMLElement>("*")].every((n) => {
      const r = n.getBoundingClientRect();
      return r.width === 0 || r.height === 0 || (r.left >= box.left - 0.5 && r.right <= box.right + 0.5);
    });
  };
  const fields = [...document.querySelectorAll<HTMLElement>(".charge-field")].map((el) => ({
    kind: el.getAttribute("data-kind"),
    text: el.innerText,
    overflow: el.scrollWidth - el.clientWidth,
    overlaps: overlaps(el),
    inside: inside(el),
  }));
  const cards = [...document.querySelectorAll<HTMLElement>(".source-card")].map((el) => ({
    text: el.innerText,
    cardsInside: [...el.querySelectorAll("a")].every((a) => {
      const r = a.getBoundingClientRect();
      const p = el.getBoundingClientRect();
      return r.width === 0 || (r.left >= p.left - 0.5 && r.right <= p.right + 0.5);
    }),
    cardsInsideAll: inside(el),
    overflow: el.scrollWidth - el.clientWidth,
    hasConsole: !!el.querySelector('a[href*="console.anthropic.com"]'),
  }));
  const rows = [...document.querySelectorAll<HTMLElement>(".agent-card")].map((el) => ({
    text: el.innerText,
    overflow: el.scrollWidth - el.clientWidth,
    tagVisible: [...el.querySelectorAll<HTMLElement>(".tag")].every((t) => t.getBoundingClientRect().width > 0 && t.getBoundingClientRect().height > 0),
    inside: inside(el),
  }));
  return { fields, cards, rows };
};

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("charging words, Funding cards and row marks in a real browser (BOS-3590)", () => {
  for (const d of devices) {
    it(`${d.name}: every kind's charge words, long agent names and the no-price mark stay inside their boxes`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(html, { waitUntil: "load" });
        const got = await page.evaluate(read);

        expect(got.fields).toHaveLength(kinds.length);
        for (const [i, [kind, words]] of kinds.entries()) {
          const f = got.fields[i]!;
          expect(f.kind).toBe(kind);
          expect(f.text).toContain(words);
          expect(f.inside, `${kind} stays inside its cell`).toBe(true);
          expect(f.overlaps, `${kind}'s label and lines do not overlap`).toBe(false);
          expect(f.overflow, `${kind} does not scroll sideways`).toBeLessThanOrEqual(1);
        }

        expect(got.cards).toHaveLength(3);
        expect(got.cards[0]!.text).toContain(longAgentName);
        expect(got.cards[0]!.text).toContain("Agents set to this account:");
        expect(got.cards[0]!.hasConsole).toBe(false);
        expect(got.cards[1]!.hasConsole).toBe(false);
        expect(got.cards[2]!.text).toContain("No agents are set to be paid from this account yet.");
        expect(got.cards[2]!.hasConsole).toBe(true);
        for (const [i, c] of got.cards.entries()) {
          expect(c.cardsInside, `card ${i} links stay inside`).toBe(true);
          expect(c.cardsInsideAll, `card ${i} text stays inside`).toBe(true);
          expect(c.overflow, `card ${i} does not scroll sideways`).toBeLessThanOrEqual(1);
        }

        expect(got.rows).toHaveLength(1);
        expect(got.rows[0]!.text).toContain("fixed monthly plan (nothing extra per run)");
        expect(got.rows[0]!.text).toContain("no price known");
        expect(got.rows[0]!.tagVisible).toBe(true);
        expect(got.rows[0]!.inside).toBe(true);
        expect(got.rows[0]!.overflow).toBeLessThanOrEqual(1);

        // Text stays inside each card's padding, not just its border (BOS-3552).
        expect(await page.evaluate(contentEdgeProblems, { boxSelector: ".card" })).toEqual([]);
        expect(await page.evaluate(contentEdgeProblems, { boxSelector: ".charge-field" })).toEqual([]);

        const out = shotPath(d.name);
        if (out) await page.screenshot({ path: out, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
