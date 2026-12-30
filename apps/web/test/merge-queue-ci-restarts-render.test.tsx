import { readdirSync, readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { DeviceReport } from "@boss-man/shared";
import { Running, Waiting } from "../src/pages/MergeQueue";
import { contentEdgeProblems } from "./content-edge";
import { launch, type Browser, type Page } from "./real-page";

// BOS-3945: a merge seat's GitHub CI wait now says how many times its run restarted and why, so a figure that drops
// from 31 minutes to 6 (the merge copy was rebuilt, the ticket ahead changed) reads as a restart rather than a stall.
// The latest restart is one line; older ones fold behind "+N earlier restarts". This renders the real Running and
// Waiting components with the real src/styles.css in a headless browser (playwright's chromium) at the owner's
// recorded device profiles plus a 390 px phone, measures geometry (the restart block sits inside its card and its
// text inside the padding, nothing runs off, the fold is collapsed), and opens the fold to check the earlier list.
//
// The browser comes from the shared harness (real-page.ts), so one cold start is paid in browser-setup's beforeAll.
// Skipped, not failed, where no browser is installed (CI's web-browser job fails on a skip).

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

const browser: Browser | null = await launch();
afterAll(async () => {
  await browser?.close();
});

const scratch = process.env.BOSSMAN_SCRATCH;
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `merge-queue-ci-restarts-${name}.png`) : null);

const at = (h: number, m: number) => new Date(2026, 11, 7, h, m, 0).toISOString();
const base = { startedAt: at(12, 0).toString(), startedBy: "Kit", minutes: 41, what: "merge_check" as const, slot: 1, overLimit: false, phase: "checking" as const };
const status = (step: string) => ({ step, since: at(12, 0), next: "It merges by itself once GitHub CI passes.", blocker: null });

// Three restarts (two rolled up): the current run began at 12:32 and the latest cause is recorded.
const restarted = {
  ...base,
  ticketId: "t1",
  ref: "BOS-3945",
  title: "A seat whose GitHub run restarted three times",
  ci: {
    minutes: 6,
    waiting: ["CI"],
    seatMinutes: 37,
    restarts: [
      { at: at(12, 10), reason: "the ticket ahead changed" },
      { at: at(12, 20), reason: "main moved and the merge copy was rebuilt" },
      { at: at(12, 32), reason: "its GitHub run failed" },
    ],
  },
};

// One restart whose cause the records don't hold: it must read "reason not recorded".
const unrecorded = {
  ...base,
  ticketId: "t2",
  ref: "BOS-3946",
  title: "A seat whose restart has no recorded cause",
  ci: { minutes: 4, waiting: ["check"], seatMinutes: 20, restarts: [{ at: at(12, 28), reason: "reason not recorded" }] },
};

// No restart: nothing extra at all.
const firstRun = {
  ...base,
  ticketId: "t3",
  ref: "BOS-3947",
  title: "A seat on its first GitHub run",
  ci: { minutes: 3, waiting: ["CI"] },
};

// A landing past its check waits only for GitHub CI and shows the same figures through its status line (the ticket
// page reads that same status line).
const waitingCi = {
  ticketId: "t4",
  ref: "BOS-3948",
  title: "A landing waiting only on GitHub CI",
  minutes: 6,
  state: "waiting_for_ci" as const,
  label: "waiting for GitHub CI on its merge copy (CI), 6 min so far (31 min since it took its place in the merge queue)",
  stuck: false,
  next: "It merges by itself once GitHub CI passes.",
  actor: "system" as const,
  decisionId: null,
  risk: "low",
  urgent: false,
  failedCheck: false,
  ci: { minutes: 6, waiting: ["CI"], seatMinutes: 31, restarts: [{ at: at(12, 26), reason: "the ticket ahead left the merge queue" }] },
  statusLine: { ...status("waiting for GitHub CI on its merge copy (CI), 6 min so far (31 min since it took its place in the merge queue)"), ci: { minutes: 6, waiting: ["CI"], seatMinutes: 31, restarts: [{ at: at(12, 26), reason: "the ticket ahead left the merge queue" }] } },
};

const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main">${renderToStaticMarkup(
  <>
    <Running rows={[restarted, unrecorded, firstRun]} slots={3} />
    <Waiting rows={[waitingCi]} />
  </>,
)}</main></body></html>`;

/** What each card shows about restarts, and where it sits. */
const read = () =>
  [...document.querySelectorAll("article.mq-item")].map((a) => {
    const el = a as HTMLElement;
    const block = el.querySelector("[data-ci-restarts]") as HTMLElement | null;
    const fold = el.querySelector("details.mq-ci-earlier") as HTMLDetailsElement | null;
    const summary = fold?.querySelector("summary") as HTMLElement | null;
    const box = el.getBoundingClientRect();
    const r = block?.getBoundingClientRect();
    return {
      text: el.innerText,
      restarts: block?.getAttribute("data-ci-restarts") ?? null,
      attempt: (el.querySelector("[data-ci-attempt]") as HTMLElement | null)?.innerText ?? null,
      latest: (el.querySelector("[data-ci-restart-latest]") as HTMLElement | null)?.innerText ?? null,
      foldOpen: fold ? fold.open : null,
      foldText: summary?.innerText ?? null,
      earlier: fold ? [...fold.querySelectorAll("[data-ci-earlier-restart]")].map((x) => (x as HTMLElement).innerText) : [],
      inside: !r || (r.left >= box.left - 0.5 && r.right <= box.right + 0.5),
      overflow: el.scrollWidth - el.clientWidth,
    };
  });

// The owner's recorded profiles (device-profiles/*.json), then a phone width of our own.
const profiles = (() => {
  const dir = new URL("./device-profiles/", import.meta.url);
  try {
    return readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => DeviceReport.parse(JSON.parse(readFileSync(new URL(f, dir), "utf8"))))
      .map((report) => {
        const r = report.readings.find((x) => x.afterScroll) ?? report.readings[0]!;
        return { name: report.label.replace(/[^a-z0-9]+/gi, "-").toLowerCase(), width: r.width, height: r.units?.dvh ?? r.height, deviceScaleFactor: r.pixelRatio, hasTouch: r.coarsePointer, isMobile: r.coarsePointer };
      });
  } catch {
    return [];
  }
})();

const devices = [...profiles, { name: "phone-390", width: 390, height: 844, deviceScaleFactor: 2, hasTouch: true, isMobile: true }];

describe.skipIf(!browser)("merge queue GitHub CI restarts in a real browser (BOS-3945)", () => {
  for (const d of devices) {
    it(`${d.name}: the latest restart is one line, two earlier ones fold, a first run shows nothing, geometry holds`, async () => {
      const page: Page = await browser!.newPage({ viewport: { width: d.width, height: d.height }, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(html, { waitUntil: "load" });
        const got = await page.evaluate(read);
        expect(got).toHaveLength(4);
        const [three, one, none, waiting] = got as [(typeof got)[0], (typeof got)[0], (typeof got)[0], (typeof got)[0]];

        // Three restarts: "Attempt 4.", the latest on one line, and two older ones behind a closed fold.
        expect(three.restarts).toBe("3");
        expect(three.attempt).toBe("Attempt 4 (3 restarts).");
        expect(three.latest).toContain("its GitHub run failed");
        expect(three.text).toContain("(37 min since it took its place in the merge queue)");
        expect(three.foldText).toBe("+2 earlier restarts");
        expect(three.foldOpen).toBe(false);
        expect(three.inside).toBe(true);

        // One restart with no recorded cause.
        expect(one.restarts).toBe("1");
        expect(one.attempt).toBe("Attempt 2 (1 restart).");
        expect(one.latest).toContain("reason not recorded");
        expect(one.foldText).toBeNull();

        // A first run: nothing extra.
        expect(none.restarts).toBeNull();
        expect(none.text).not.toMatch(/Attempt \d/);
        expect(none.text).not.toMatch(/Restarted/);

        // A landing waiting only on CI shows the same figures through its status line.
        expect(waiting.restarts).toBe("1");
        expect(waiting.attempt).toBe("Attempt 2 (1 restart).");
        expect(waiting.latest).toContain("the ticket ahead left the merge queue");

        for (const row of got) {
          expect(row.inside).toBe(true);
          expect(row.overflow).toBeLessThanOrEqual(1);
        }
        // The text stays inside each row's padding, not just its border (BOS-3552, docs/28).
        expect(await page.evaluate(contentEdgeProblems, { boxSelector: "article.mq-item" })).toEqual([]);

        const shot = await shotPath(d.name);
        if (shot) await page.screenshot({ path: shot, fullPage: true });

        // Open the fold and check each earlier restart carries its own time and reason, still inside the card.
        await page.evaluate(() => {
          (document.querySelector("details.mq-ci-earlier") as HTMLDetailsElement | null)?.setAttribute("open", "");
        });
        const opened = await page.evaluate(read);
        expect(opened[0]!.foldOpen).toBe(true);
        expect(opened[0]!.earlier).toHaveLength(2);
        expect(opened[0]!.earlier.join(" ")).toContain("the ticket ahead changed");
        expect(opened[0]!.earlier.join(" ")).toContain("main moved and the merge copy was rebuilt");
        expect(await page.evaluate(contentEdgeProblems, { boxSelector: "article.mq-item" })).toEqual([]);
        const openShot = await shotPath(`${d.name}-expanded`);
        if (openShot) await page.screenshot({ path: openShot, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
