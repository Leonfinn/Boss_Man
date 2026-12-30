// BOS-3715 criteria 1 and 2: a held or Blocked ticket's page shows its whole wait chain to the end (each link's
// state and assignee), and after an approval on a held ticket it says what the approval did. Rendered from the real
// component with the real styles.css in a headless browser at the owner's two devices (Brave 1667, Safari 1550) and
// a 390 px phone, seeding a long agent name and several links. It checks the words are on screen, every link has a
// working link, and nothing runs off its card, rather than that classes exist. Skipped, not failed, where no browser
// is installed (CI's web-browser job fails on a skip).
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import type { TicketDetail, WaitChainLink } from "../src/api";
import { TicketWaitChain, approvalResultWords, linkWords } from "../src/components/TicketWaitChain";
import { contentEdgeProblems } from "./content-edge";

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

type Page = {
  setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>;
  evaluate: <T, A>(fn: (a: A) => T, arg?: A) => Promise<T>;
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

const t = { companyId: "c1", ref: "APP-42" } as TicketDetail;

const link = (over: Partial<WaitChainLink>): WaitChainLink => ({ id: "x", kind: "ticket", ref: "APP-1", title: "A task", state: "review", assignee: "X", open: true, depth: 1, ...over, link: `#/tickets/${over.id ?? "x"}` });

// A four-link chain with a long agent name, in each state, so every line has something to wrap.
const fourLinks: WaitChainLink[] = [
  link({ id: "b", ref: "APP-50", title: "Plan the export job so it survives a restart mid-run", state: "in_progress", assignee: "Bartholomew Featherstonehaugh", depth: 1 }),
  link({ id: "c", ref: "APP-51", title: "Decide the storage layout", state: "review", assignee: "Carl", depth: 2 }),
  link({ id: "d", ref: "APP-52", title: "Agree the data retention rule", state: "blocked", assignee: null, depth: 3 }),
  link({ id: "e", ref: "APP-53", title: "Approve the retention rule", state: "ready", assignee: "Dana", depth: 4 }),
];

const page = (inner: string) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main" style="padding:24px;max-width:1100px"><div class="card" style="margin-bottom:16px"><strong>Passed, held:</strong> the reviews passed.</div>${inner}</main></body></html>`;

const heldHtml = page(renderToStaticMarkup(<TicketWaitChain t={t} chain={{ links: fourLinks, chainEnds: true }} approved={false} />));
const approvedHtml = page(renderToStaticMarkup(<TicketWaitChain t={t} chain={{ links: fourLinks, chainEnds: true }} approved={true} />));

/** Read the chain card: its text, the number of working links, and whether anything crosses the card's content edge. */
const read = () => {
  const card = document.querySelector('[data-ticket-wait-chain="true"]') as HTMLElement | null;
  const items = [...document.querySelectorAll('[data-ticket-wait-chain="true"] li a')] as HTMLAnchorElement[];
  const box = card?.getBoundingClientRect();
  return {
    text: card?.innerText ?? "",
    links: items.map((a) => ({ href: a.getAttribute("href"), visible: a.getBoundingClientRect().width > 0 && a.getBoundingClientRect().height > 0 })),
    overflow: card ? card.scrollWidth - card.clientWidth : 0,
    inside: !card || !box || [...(card.querySelectorAll("li, p") as NodeListOf<HTMLElement>)].every((el) => {
      const r = el.getBoundingClientRect();
      return r.left >= box.left - 0.5 && r.right <= box.right + 0.5;
    }),
  };
};

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe("BOS-3715 wait chain words follow open links (round 5)", () => {
  it("A waits on B open, which once waited on C done: the list ends at B, not C", () => {
    const links = [
      link({ id: "b", ref: "APP-50", state: "in_progress", assignee: "Bella", open: true, depth: 1 }),
      link({ id: "c", ref: "APP-53", state: "done", assignee: "Dana", open: false, depth: 2 }),
    ];
    const words = approvalResultWords(links);
    expect(words).toBe("approved; merges after APP-50 (in progress, assigned to Bella)");
    expect(words).not.toContain("APP-53");
    const html = renderToStaticMarkup(<TicketWaitChain t={t} chain={{ links, chainEnds: true }} approved={true} />);
    expect(html).toContain("APP-53");
    expect(html).toContain("done, so the list stops here");
  });

  it("a finished ticket still saying review reads merged", () => {
    expect(linkWords(link({ id: "c", ref: "APP-51", state: "review", assignee: "Carl", open: false, depth: 2 }))).toContain("(merged, assigned to Carl)");
  });

  it("an owner-waiting blocker reads waiting for you, not blocked (BOS-3711)", () => {
    const b = link({ id: "b", ref: "APP-50", state: "blocked", waitingOnOwner: true, reviewStage: null, assignee: "Bella", depth: 1 });
    expect(linkWords(b)).toContain("(waiting for you, assigned to Bella)");
    expect(linkWords(b)).not.toContain("blocked");
    expect(approvalResultWords([b])).toBe("approved; merges after APP-50 (waiting for you, assigned to Bella)");
  });

  it("a passed review blocker reads approved, waiting to merge from its lane facts (BOS-3711)", () => {
    const b = link({ id: "b", ref: "APP-50", state: "review", reviewStage: "merging", waitingOnOwner: false, assignee: "Bella", depth: 1 });
    expect(linkWords(b)).toContain("(approved, waiting to merge, assigned to Bella)");
  });

  it("a chain whose only deeper link is finished does not show the chain on a held ticket", () => {
    const links = [
      link({ id: "b", ref: "APP-50", state: "in_progress", assignee: "Bella", open: true, depth: 1 }),
      link({ id: "c", ref: "APP-53", state: "done", assignee: "Dana", open: false, depth: 2 }),
    ];
    expect(renderToStaticMarkup(<TicketWaitChain t={t} chain={{ links, chainEnds: true }} approved={false} />)).toBe("");
  });
});

describe.skipIf(!browser)("ticket wait chain in a real browser (BOS-3715)", () => {
  for (const d of devices) {
    it(`${d.name}: a four-link chain names every link with its state and assignee, nothing runs off the card`, async () => {
      const p = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await p.setContent(heldHtml, { waitUntil: "load" });
        const got = await p.evaluate(read);
        expect(got.text).toContain("What it is waiting on, to the end");
        expect(got.text).toContain("APP-50 Plan the export job so it survives a restart mid-run (in progress, assigned to Bartholomew Featherstonehaugh)");
        expect(got.text).toContain("APP-51 Decide the storage layout (in review, assigned to Carl)");
        expect(got.text).toContain("APP-52 Agree the data retention rule (blocked)");
        expect(got.text).toContain("APP-53 Approve the retention rule (ready, assigned to Dana)");
        // Every link is a real, visible link to its own ticket page.
        expect(got.links.map((l) => l.href)).toEqual(["#/tickets/b", "#/tickets/c", "#/tickets/d", "#/tickets/e"]);
        expect(got.links.every((l) => l.visible)).toBe(true);
        // Nothing runs off the card, sideways or across its padding.
        expect(got.overflow).toBeLessThanOrEqual(1);
        expect(got.inside).toBe(true);
        expect(await p.evaluate(contentEdgeProblems, { boxSelector: '[data-ticket-wait-chain="true"]' })).toEqual([]);
      } finally {
        await p.close();
      }
    });

    it(`${d.name}: after approval it says the work is not live, what it merges after and who is on it`, async () => {
      const p = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await p.setContent(approvedHtml, { waitUntil: "load" });
        const got = await p.evaluate(read);
        expect(got.text).toContain("This approval did not put the work live");
        expect(got.text).toContain("approved; merges after APP-50 (in progress, assigned to Bartholomew Featherstonehaugh)");
        expect(got.text).toContain("the list ends at APP-53 (ready, assigned to Dana)");
        expect(got.overflow).toBeLessThanOrEqual(1);
        expect(await p.evaluate(contentEdgeProblems, { boxSelector: '[data-ticket-wait-chain="true"]' })).toEqual([]);
      } finally {
        await p.close();
      }
    });
  }
});
