import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { TicketWaitLine } from "../src/components/TicketWaitLine";
import { waitLine, type WaitLineBlocker, type WaitLineTicket } from "../src/ticket-wait-line";

// BOS-3077: the ticket page says at the top what the ticket waits for. This lays the real line out with the real
// styles.css under the page heading, in a headless browser at the owner's two devices and a 390 phone, and checks the
// line is on the first screen (its bottom is above the viewport's bottom), is not cut off, and the page doesn't grow
// sideways. Skipped, not failed, where no browser is installed (CI's web-browser job fails on a skip).

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

type Page = {
  setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>;
  evaluate: <T>(fn: () => T) => Promise<T>;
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

const mergedEnd = new Date(Date.now() + 3 * 86_400_000).toISOString();
const merged: WaitLineTicket = { systemState: "watching", watchingFor: "No spam message reaches the inbox for three days", watchUntil: mergedEnd, watchEndsAt: mergedEnd, watchEndDefault: false };
const blockedUntil: WaitLineTicket = { systemState: "blocked", blockedUntil: "2026-12-02T17:37:53Z", blockedUntilReason: "the vendor ships the fix on 12/2, then the agent retries the import" };
const checking: WaitLineTicket = { systemState: "review", checkHoldAt: "2026-11-29T10:00:00Z" };
// BOS-4621: a ticket held in review with its quick check passed and GitHub's CI deferred (a refused push, or an open fix).
// The host words are real-shaped, as hostRefusalWords keeps them from the runner's push error.
const checkingDeferredPush: WaitLineTicket = { systemState: "review", checkHoldAt: "2026-11-29T10:00:00Z", checkDeferred: { why: "push", fixes: [], hostWords: "Your account is suspended. Please visit https://support.github" } };
const checkingDeferredUnreachable: WaitLineTicket = { systemState: "review", checkHoldAt: "2026-11-29T10:00:00Z", checkDeferred: { why: "push", fixes: [], hostWords: "Failed to connect to github.com port 443 after 75001 ms: Couldn't connect to server" } };
const checkingDeferredFix: WaitLineTicket = { systemState: "review", checkHoldAt: "2026-11-29T10:00:00Z", checkDeferred: { why: "fix", fixes: ["BOS-4230"] } };
// BOS-3157: the same watching facts, with an open owner card, in a block of its own.
const card = { id: "card-1", question: "Shall I keep watching another week?" };
// BOS-3163: a Blocked task that waits on another task (linked) or on an event.
const onTask: WaitLineTicket = { systemState: "blocked" };
const onTaskLinks: WaitLineBlocker[] = [{ kind: "ticket", id: "b1", number: 10, ref: "FERN-10", state: "watching", open: true, until: "done", link: "#/tickets/b1" }];
const onEvent: WaitLineTicket = { systemState: "blocked", watchTrigger: "server_update" };
const states: Record<string, [WaitLineTicket, WaitLineBlocker[], typeof card | null]> = {
  watching: [merged, [], null],
  "watching-card": [merged, [], card],
  "blocked-until": [blockedUntil, [], null],
  checking: [checking, [], null],
  // BOS-4423: the longest Being checked text, with the GitHub budget wait.
  "checking-budget": [{ ...checking, githubBudgetWait: "waiting for GitHub budget, next slot at 14:05 UTC" }, [], null],
  "checking-deferred-push": [checkingDeferredPush, [], null],
  "checking-deferred-unreachable": [checkingDeferredUnreachable, [], null],
  "checking-deferred-fix": [checkingDeferredFix, [], null],
  "blocked-on-ticket": [onTask, onTaskLinks, null],
  "blocked-on-event": [onEvent, [], null],
};

const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main">${Object.entries(states)
  .map(([k, [t, w, c]]) => `<section data-state="${k}"><header class="page-head"><div><p class="label">Fernleaf · task · FERN-18</p><h1>A ticket title</h1></div></header>${renderToStaticMarkup(<TicketWaitLine wait={waitLine(t, false, w, c)!} />)}</section>`)
  .join("")}</main></body></html>`;

const read = () =>
  [...document.querySelectorAll("section[data-state]")].map((s) => {
    const line = s.querySelector("[data-testid=ticket-wait-line]") as HTMLElement;
    const r = line.getBoundingClientRect();
    return {
      state: s.getAttribute("data-state"),
      text: line.innerText,
      bottom: r.bottom + window.scrollY,
      overflow: line.scrollWidth - line.clientWidth,
      pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      inside: r.left >= -0.5 && r.right <= window.innerWidth + 0.5,
      // BOS-3163: the blocking task's link, laid out inside the line.
      linkInside: (() => {
        const a = line.querySelector("a")?.getBoundingClientRect();
        return a ? a.width > 0 && a.left >= r.left - 0.5 && a.right <= r.right + 0.5 : null;
      })(),
    };
  });

const devices = [
  { name: "brave-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "safari-1550x1611", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "phone-380", viewport: { width: 380, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("the ticket page's wait line in a real browser (BOS-3077)", () => {
  for (const d of devices) {
    it(`${d.name}: is on the first screen and fits`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(html, { waitUntil: "load" });
        const got = await page.evaluate(read);
        const first = got[0]!;
        // Only the first block's position is "the top of the page"; the others sit below it in this test page.
        expect(first.state).toBe("watching");
        expect(first.bottom).toBeLessThanOrEqual(d.viewport.height);
        for (const g of got) {
          expect(g.text).toMatch(/Nothing|asks anything of you|Reviewers are woken/);
          expect(g.overflow).toBeLessThanOrEqual(1);
          expect(g.pageOverflow).toBeLessThanOrEqual(1);
          expect(g.inside).toBe(true);
          // A linked line (the blocking task, or the open card) keeps its link inside the line.
          expect(g.linkInside).toBe(g.state === "blocked-on-ticket" || g.state === "watching-card" ? true : null);
        }
        expect(got.find((g) => g.state === "blocked-on-ticket")?.text).toMatch(/^Blocked: waits on FERN-10 \(merged, watching\)\./);
        expect(got.find((g) => g.state === "blocked-on-event")?.text).toMatch(/^Blocked: waits for the next server update\./);
        // BOS-4621: a ticket really being checked keeps "Being checked"; a ticket held for deferred pre-review CI says its
        // quick check passed and names why GitHub CI is held, on both causes.
        expect(got.find((g) => g.state === "checking")?.text).toMatch(/^Being checked: its quick check is queued or running\./);
        const deferredPush = got.find((g) => g.state === "checking-deferred-push")!;
        expect(deferredPush.text).toMatch(/^Quick check passed, held for GitHub CI: GitHub refused Boss Man's push or could not be reached \(Your account is suspended\. Please visit https:\/\/support\.github\)\. Boss Man tries it again by itself\./);
        expect(deferredPush.text).not.toContain("queued or running");
        const deferredUnreachable = got.find((g) => g.state === "checking-deferred-unreachable")!;
        expect(deferredUnreachable.text).toMatch(/^Quick check passed, held for GitHub CI: GitHub refused Boss Man's push or could not be reached \(Failed to connect to github\.com port 443 after 75001 ms: Couldn't connect to server\)\. Boss Man tries it again by itself\./);
        expect(deferredUnreachable.text).not.toContain("queued or running");
        expect(deferredUnreachable.text).not.toContain("Couldn't push the merge commit");
        const deferredFix = got.find((g) => g.state === "checking-deferred-fix")!;
        expect(deferredFix.text).toMatch(/^Quick check passed, held for GitHub CI: it waits on BOS-4230 \(which fixes the merge check\) to be merged and live\. It starts by itself once that is done\./);
        expect(deferredFix.text).not.toContain("queued or running");
        expect(got.find((g) => g.state === "checking-budget")?.text).toContain("next slot at 14:05 UTC");
        // BOS-3157: with a card open on the ticket, the line names the question and links to it, and never says nothing is needed.
        const withCard = got.find((g) => g.state === "watching-card")!;
        expect(withCard.text).toContain("One question needs your answer: Shall I keep watching another week?.");
        expect(withCard.text).not.toContain("asks anything of you");
        expect(got.find((g) => g.state === "watching")!.text).toContain("asks anything of you");
        if (scratch) await page.screenshot({ path: `${scratch}/ticket-wait-line-${d.name}.png`, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
