import { mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { TrialLines } from "../src/pages/settings/System";
import { updateStatus, type MaintenanceView, type SelfDeployView } from "../src/pages/settings/updates";
import { contentEdgeProblems } from "./content-edge";

// BOS-4751: a queued runner update blocked by a merged change to scripts/update-runner.sh that is not live yet.
// The Updates panel names the lasting blocker (and that nothing needs pressing) instead of the trial countdown.
// This renders the real status box and TrialLines with the real styles.css in headless Chromium at the owner's
// two desktop widths and a 390 px phone, with the update-script blocker and a long free-text blocker, and checks
// every line stays inside the box's padding, no boxes overlap and there is no sideways scroll.
// Skipped, not failed, where no browser is installed (same pattern as updates-wrap-up-render.test.tsx).

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

type Page = {
  setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>;
  evaluate: <T, A>(fn: (arg: A) => T, arg?: A) => Promise<T>;
  screenshot: (opts: { path: string; fullPage?: boolean }) => Promise<unknown>;
  close: () => Promise<void>;
};
type Browser = { newPage: (opts?: { viewport?: { width: number; height: number }; hasTouch?: boolean; isMobile?: boolean }) => Promise<Page>; close: () => Promise<void> };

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

const out = process.env.BOSSMAN_SCRATCH;
const NOW = Date.parse("2026-12-24T13:38:00.000Z");
const T = (hhmm: string) => `2026-12-24T${hhmm}:00.000Z`;
const view: SelfDeployView = {
  enabled: true,
  pending: false,
  status: { result: "deployed", message: "", target: "server", to_commit: "9da75d84", ended: T("13:35"), started: T("13:32") },
  available: { tip: "9da75d84", deployed: "9da75d84", checkedAt: T("13:37") },
  deployer: { reportedAt: T("13:37"), late: false },
  trial: { endsAt: T("13:50"), seconds: 900 },
};

// The finite blocker wording from runnerBlocker, plus a long sentence with a 60-character unbroken run.
const blockers = [
  "waiting for BOS-1717 to go live: it fixes the runner update itself, so the runners can't be updated yet.",
  `the runner update built from 9da75d84 failed and won't be retried, so the runners update with the next server version. ${"x".repeat(60)} is what the failure record names as the cause of the stopped build.`,
];

const pageHtml = (blocked: string) => {
  const v: SelfDeployView = { ...view, runnerQueue: { pressedAt: T("13:36"), startsAt: T("13:50"), why: blocked, blocked } };
  const maint = {} as MaintenanceView;
  const st = updateStatus(v, maint, null, NOW);
  const lines = renderToStaticMarkup(<TrialLines trial={v.trial ?? null} wait={null} now={NOW} queue={v.runnerQueue ?? null} />);
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main"><section class="card"><h2>Updates</h2><div class="upd-status ${st.tone}" data-testid="update-status"><span class="tag ${st.tone}">${st.tag}</span><div class="upd-status-body"><p class="upd-say">${st.say}</p><p class="muted" style="font-size:14px">${st.more}</p>${lines}</div></div></section></main></body></html>`;
};

const read = () => {
  const boxEl = document.querySelector('[data-testid="update-status"]')!;
  const box = boxEl.getBoundingClientRect();
  const bodyEl = boxEl.querySelector(".upd-status-body")!;
  const body = bodyEl.getBoundingClientRect();
  const blockedEl = document.querySelector('[data-testid="runner-queue-blocked"]') as HTMLElement | null;
  const blockedRect = blockedEl?.getBoundingClientRect() ?? null;
  const progress = boxEl.querySelector(".upd-bar")?.getBoundingClientRect() ?? null;
  const ps = Array.from(boxEl.querySelectorAll("p")).map((p) => p.getBoundingClientRect());
  let overlap = false;
  for (let i = 0; i < ps.length; i++) {
    for (let j = i + 1; j < ps.length; j++) {
      const a = ps[i]!;
      const b = ps[j]!;
      if (a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5) overlap = true;
    }
  }
  return {
    text: blockedEl?.innerText ?? "",
    hasBlocked: !!blockedEl,
    hasTrial: !!boxEl.querySelector('[data-testid="runner-trial"]'),
    hasQueueLine: !!boxEl.querySelector('[data-testid="runner-queue"]'),
    insideBox: !!blockedRect && blockedRect.left >= box.left - 1 && blockedRect.right <= box.right + 1,
    insideBody: !!blockedRect && blockedRect.left >= body.left - 1 && blockedRect.right <= body.right + 1,
    belowProgress: !progress || !blockedRect || blockedRect.top >= progress.bottom - 0.5,
    overlap,
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    boxScroll: boxEl.scrollWidth - boxEl.clientWidth,
  };
};

describe.skipIf(!browser)("Updates panel names a lasting blocker on a queued runner update (BOS-4751)", () => {
  for (const w of [
    { name: "safari-1550", viewport: { width: 1550, height: 1611 } },
    { name: "brave-1667x724", viewport: { width: 1667, height: 724 }, hasTouch: true },
    { name: "phone-390", viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true },
  ]) {
    for (const [i, blocked] of blockers.entries()) {
      it(`${w.name} blocker ${i + 1}: names the blocker and no action needed, inside the box, no sideways scroll`, async () => {
        const page = await browser!.newPage({ viewport: w.viewport, hasTouch: w.hasTouch, isMobile: w.isMobile });
        try {
          await page.setContent(pageHtml(blocked), { waitUntil: "load" });
          const got = await page.evaluate(read);
          expect(got.hasBlocked).toBe(true);
          expect(got.text).toContain("The runner update is queued and waiting.");
          expect(got.text).toContain("You don't need to do anything for the runner update");
          expect(got.text).toContain("you may be asked to approve it");
          expect(got.text).toContain(blocked[0]!.toUpperCase() + blocked.slice(1));
          expect(got.hasTrial).toBe(false);
          expect(got.hasQueueLine).toBe(false);
          expect(got.insideBox).toBe(true);
          expect(got.insideBody).toBe(true);
          expect(got.belowProgress).toBe(true);
          expect(got.overlap).toBe(false);
          expect(got.overflow).toBeLessThanOrEqual(0);
          expect(got.boxScroll).toBeLessThanOrEqual(1);
          // The text stays inside the box's padding, not just its border (BOS-3552; docs/28).
          expect(await page.evaluate(contentEdgeProblems, { boxSelector: '[data-testid="update-status"]' })).toEqual([]);
          if (out) {
            mkdirSync(out, { recursive: true });
            await page.screenshot({ path: path.join(out, `bos-4751-render-${w.name}-${i + 1}.png`), fullPage: true });
          }
        } finally {
          await page.close();
        }
      });
    }
  }
});
