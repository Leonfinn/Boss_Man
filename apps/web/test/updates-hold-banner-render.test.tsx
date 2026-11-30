import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { TrialLines } from "../src/pages/settings/System";
import { updateStatus, type SelfDeployView } from "../src/pages/settings/updates";

// A rendering check of the Updates status box in a real browser (BOS-3079). The box used to tell the owner two
// opposite things at once ("try again once" beside "not now"; "you don't need to do anything" beside "press Build
// and update runners"). This renders the real box (its sentence, next line, buttons and TrialLines) with the real
// styles.css in headless Chromium at the owner's two desktop profiles and a 390 px phone, for four states: failed
// with a hold, update ready with a hold, a runner failure with two holds, and in trial. It measures geometry (each
// line sits inside the box and wraps rather than running off it; the box doesn't scroll sideways; the advice is on
// screen once) rather than checking that classes exist. Skipped, not failed, where no browser is installed.
//
// The screenshots for the ticket come from scripts/screenshot.mjs --api on the real page, not from here.

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

type Rect = { left: number; right: number; top: number; bottom: number; width: number; height: number };
type Page = {
  setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>;
  evaluate: <T>(fn: () => T) => Promise<T>;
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

const NOW = Date.parse("2026-11-30T12:00:00.000Z");
const iso = (min: number) => new Date(NOW + min * 60_000).toISOString();
const base = (over: Partial<SelfDeployView> = {}): SelfDeployView => ({ enabled: true, pending: false, status: null, available: { tip: "aaaaaaa1", deployed: "aaaaaaa1", checkedAt: iso(-3) }, deployer: { reportedAt: iso(-1), late: false }, ...over });
const offered = (over: Partial<SelfDeployView> = {}) => base({ available: { tip: "bbbbbbb2", deployed: "aaaaaaa1", checkedAt: iso(-3), commits: [{ sha: "x", subject: 'Merge "A change" (00000000-0000-4000-8000-000000000001)' }] }, ...over });
const st = (over: Partial<NonNullable<SelfDeployView["status"]>>) => ({ result: "deployed", message: "", target: "server", to_commit: "aaaaaaa1", ended: iso(-60), started: iso(-65), ...over });
const held = (over: Partial<NonNullable<SelfDeployView["failureHolds"]>[number]> = {}) => ({ subject: "server_deploy" as const, commit: "aaaaaaa1", since: iso(-30), failedAt: iso(-30), releaseBy: iso(90), outcome: null, notNow: true, words: "Held: the last server update (to aaaaaaaa) failed at {{at}}. Basil is looking into it. Trying again now may fail the same way, so wait until we tell you a retry is safe.", ...over });

function Box({ view }: { view: SelfDeployView }) {
  const s = updateStatus(view, null, null, NOW);
  return (
    <div className={`upd-status ${s.tone}`} data-testid="update-status">
      <span className={`tag ${s.tone}`} data-testid="update-tag">{s.tag}</span>
      <div className="upd-status-body">
        <p className="upd-say">{s.say}</p>
        {s.more && <p className="muted" style={{ fontSize: 14 }}>{s.more}</p>}
        {s.next && <p style={{ fontSize: 14 }} data-testid="update-next">{s.next}</p>}
        <TrialLines trial={view.trial ?? null} now={NOW} failureHolds={view.failureHolds ?? []} />
      </div>
      {(s.primary || s.normal.length > 0) && (
        <div className="upd-main">
          {s.primary && <button type="button" className={`btn${s.primary.blue ? " primary" : ""}`} data-blue={s.primary.blue ? "true" : "false"}>{s.primary.label}</button>}
          {s.normal.map((b) => <button key={b.id} type="button" className="btn">{b.label}</button>)}
        </div>
      )}
    </div>
  );
}

const states: { name: string; view: SelfDeployView; adviceOnce?: boolean; trial?: boolean; noBlue?: boolean }[] = [
  { name: "failed-held", view: offered({ status: st({ result: "rolled_back", message: "Rolled back to abc12345: the smoke test (setup page) failed" }), failureHolds: [held()] }), noBlue: true },
  { name: "ready-held", view: offered({ failureHolds: [held()] }), noBlue: true },
  {
    name: "runner-two-holds",
    view: offered({
      status: st({ result: "failed", target: "runner", message: "The runner image build failed: no space left on device." }),
      failureHolds: [held(), held({ subject: "runner_update", words: "Held: the last runner update (built from bbbbbbbb) failed at {{at}}. Dougal is looking into it. Trying again now may fail the same way, so wait until we tell you a retry is safe." })],
    }),
    adviceOnce: true,
    noBlue: true,
  },
  { name: "in-trial", view: offered({ trial: { endsAt: iso(14), seconds: 900 } }), trial: true },
];

const html = (view: SelfDeployView) =>
  `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}\nbody{margin:0} main{padding:16px; max-width:1100px}</style></head><body><main><section class="panel"><h3>Updates</h3>${renderToStaticMarkup(<Box view={view} />)}</section></main></body></html>`;

const read = () => {
  const box = document.querySelector('[data-testid="update-status"]') as HTMLElement;
  const b = box.getBoundingClientRect();
  const inside = (el: Element) => {
    const r = (el as HTMLElement).getBoundingClientRect();
    return r.left >= b.left - 1 && r.right <= b.right + 1 && r.width > 0 && r.top >= b.top - 1 && r.bottom <= b.bottom + 1;
  };
  const lines = [...box.querySelectorAll(".upd-status-body p")];
  const body = box.querySelector(".upd-status-body") as HTMLElement;
  const blue = [...box.querySelectorAll("button")].filter((x) => x.getAttribute("data-blue") === "true");
  const text = box.innerText;
  return {
    text,
    linesInside: lines.every(inside),
    bodyOverflow: body.scrollWidth - body.clientWidth,
    pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    blueCount: blue.length,
    advice: text.toLowerCase().split("wait until we tell you a retry is safe").length - 1,
    holds: box.querySelectorAll('[data-testid="failure-hold"]').length,
  };
};

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("Updates status box gives one advice at a time, in a real browser (BOS-3079)", () => {
  for (const d of devices) {
    for (const s of states) {
      it(`${d.name} ${s.name}: lines inside the box, no sideways scroll, one advice`, async () => {
        const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
        try {
          await page.setContent(html(s.view), { waitUntil: "load" });
          const got = await page.evaluate(read);
          expect(got.linesInside).toBe(true);
          expect(got.bodyOverflow).toBeLessThanOrEqual(1);
          expect(got.pageOverflow).toBeLessThanOrEqual(1);
          // One piece of advice: a failure under a waiting hold shows no blue main button.
          if (s.noBlue) expect(got.blueCount).toBe(0);
          if (s.adviceOnce) {
            expect(got.holds).toBe(2);
            expect(got.advice).toBe(1);
          }
          if (s.trial) {
            expect(got.text).toContain("You don't need to do anything.");
            expect(got.text).not.toContain("Press Build and update runners");
            // BOS-3090: "Boss Man watches…" appears once in the box at every width, including 390.
            expect((got.text.match(/Boss Man watches/g) ?? []).length).toBe(1);
          }
          // BOS-3090: no server-zone stamp (UTC) anywhere in the box's hold or trial lines.
          expect(got.text).not.toContain("UTC");
        } finally {
          await page.close();
        }
      });
    }
  }
});
