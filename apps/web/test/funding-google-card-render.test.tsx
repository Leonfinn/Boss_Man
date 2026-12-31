import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { GOOGLE_SIGNIN_COPY_READ } from "@boss-man/shared";
import { GoogleAccount } from "../src/pages/Funding";
import type { FundingSource } from "../src/api";

// BOS-3379: a Google subscription's card on the Funding page signs in to Google's agy on the runner. This renders the
// real GoogleAccount part with the real styles.css in a headless browser at the owner's two devices (Safari 1550 wide,
// the Brave foldable 1667×724) and a phone, in the two states the owner meets: waiting for the code (link and code box
// shown) and signed in. It checks the words the owner reads, that the code box is wide enough to paste into, and that
// nothing runs off the card.
//
// Skipped, not failed, where no browser is installed (CI's web-browser job fails on a skip).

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

// Opt-in proof: with BOSSMAN_SCRATCH set, a full-page screenshot per device. Never a repo file.
const scratch = process.env.BOSSMAN_SCRATCH;
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `funding-google-card-${name}.png`) : null);

const base: FundingSource = { id: "11111111-2222-4333-8444-555555555555", name: "Google AI Pro", kind: "subscription", provider: "google", monthlyGrantMicros: null, signinCheckedAt: "2026-12-03T18:40:00Z" };
const waiting = renderToStaticMarkup(<GoogleAccount source={{ ...base, signinState: "signed_out" }} startLink={{ url: "https://accounts.google.com/o/oauth2/v2/auth?state=made-up", expiresAt: "2026-12-03T19:00:00Z" }} />);
const signedIn = renderToStaticMarkup(<GoogleAccount source={{ ...base, id: "22222222-2222-4333-8444-555555555555", signinState: "signed_in" }} />);
// BOS-4616: signed in, but the runner isn't starting Google's tool. The longest reason the runner sends.
const STOP = "Google agents are waiting because Boss Man couldn't confirm that Google's agy tool 1.5.24 keeps other programs on this machine away from its sign-in: this machine can't check which programs that tool starts (prctl(PR_SET_NO_NEW_PRIVS): Operation not permitted); it needs Linux 5.5 or newer. It is checked again within 10 minutes. Other agents are not affected.";
const stopped = renderToStaticMarkup(<GoogleAccount source={{ ...base, id: "33333333-2222-4333-8444-555555555555", signinState: "signed_in", signinStopReason: STOP }} />);
const neverRead = renderToStaticMarkup(<GoogleAccount source={{ ...base, id: "44444444-2222-4333-8444-555555555555", signinState: "unknown", signinStopReason: STOP }} />);
const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main"><section class="card source-card" data-state="waiting">${waiting}</section><section class="card source-card" data-state="signed-in">${signedIn}</section><section class="card source-card" data-state="stopped">${stopped}</section><section class="card source-card" data-state="never-read">${neverRead}</section></main></body></html>`;

const read = () =>
  [...document.querySelectorAll("section.source-card")].map((card) => {
    const el = card as HTMLElement;
    // BOS-4144: Google's terms fold under "About this sign-in", closed once signed in, so open folds before reading the
    // card's text and measuring (an opened fold only adds width, so the fit check still holds).
    for (const d of el.querySelectorAll("details")) (d as HTMLDetailsElement).open = true;
    const box = el.getBoundingClientRect();
    const inside = (n: Element) => {
      const r = n.getBoundingClientRect();
      return r.left >= box.left - 0.5 && r.right <= box.right + 0.5;
    };
    const input = el.querySelector("input") as HTMLInputElement | null;
    const link = el.querySelector("a[href^='https://accounts.google.com/']") as HTMLAnchorElement | null;
    return {
      state: el.dataset.state,
      text: el.innerText,
      buttons: [...el.querySelectorAll("button")].map((b) => b.textContent?.trim()),
      allInside: [...el.querySelectorAll("button, input, a, span")].every(inside),
      overflow: el.scrollWidth - el.clientWidth,
      inputWidth: input ? input.getBoundingClientRect().width : null,
      inputLabel: input ? (el.querySelector(`label[for="${input.id}"]`)?.textContent ?? null) : null,
      linkVisible: !!link && link.getBoundingClientRect().width > 0,
    };
  });

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("the Google subscription card in a real browser (BOS-3379)", () => {
  for (const d of devices) {
    it(`${d.name}: the sign-in steps and the code box fit; a signed-in card offers sign out`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(html, { waitUntil: "load" });
        const cards = await page.evaluate(read);
        const [wait, done, stop, unread] = ["waiting", "signed-in", "stopped", "never-read"].map((s) => cards.find((c) => c.state === s)!) as [(typeof cards)[0], (typeof cards)[0], (typeof cards)[0], (typeof cards)[0]];

        expect(wait.text).toContain("Not signed in: Google agents are waiting");
        expect(wait.text).toContain("Open Google's sign-in page on any device");
        expect(wait.linkVisible).toBe(true);
        expect(wait.inputLabel).toBe("Code from Google");
        // A Google code is long: the box is at least 200 px wide on every device.
        expect(wait.inputWidth!).toBeGreaterThanOrEqual(200);
        expect(wait.buttons).toEqual(["Get a new link", "Check now", "Send code"]);
        expect(wait.text).toMatch(/personal Google Account \(not Workspace\)/);
        expect(wait.text).toMatch(/never reaches Boss Man's server/);
        // Security round 1 (B2): before the owner picks an account, the card says when agents can read the sign-in (BOS-4549:
        // with the fence off, and that the fence is not a full answer) and that it reaches the account's Cloud projects, in
        // both states, and the warning fits the card.
        for (const c of [wait, done]) {
          expect(c.text).toContain("With the agent fence off, agents on Google models can read this sign-in.");
          // BOS-4438: the shared sentence the guide shows too; it must still say both what the fence does and that it is not a full answer.
          expect(c.text).toContain(GOOGLE_SIGNIN_COPY_READ);
          expect(c.text).toMatch(/With the agent fence on, .* an agent that tried on purpose might still find a way/);
          expect(c.text).toMatch(/With the fence Off, .* commands in a Google run can read it/);
          expect(c.text).toMatch(/Google Cloud projects/);
          expect(c.text).toMatch(/Google Account you keep only for this/);
        }

        expect(done.text).toContain("Signed in on the runner");
        expect(done.buttons).toEqual(["Sign in to Google", "Sign out of Google", "Check now"]);
        expect(done.inputWidth).toBeNull();
        expect(done.text).not.toContain("Signing in again doesn't help");

        // BOS-4616: the runner's reason in full, no talk of a sign-in that would help, and Sign out still there.
        for (const c of [stop, unread]) {
          expect(c.text).toContain(STOP);
          expect(c.text).toContain("Signing in again doesn't help.");
          expect(c.text).not.toMatch(/couldn't read Google's answer|Not signed in/);
        }
        expect(stop.text).toContain("Signed in on the runner");
        expect(stop.buttons).toContain("Sign out of Google");
        expect(unread.text).toContain("Sign-in not checked");

        for (const c of [wait, done, stop, unread]) {
          expect(c.allInside, c.state).toBe(true);
          expect(c.overflow, c.state).toBeLessThanOrEqual(1);
          expect(c.text).not.toMatch(/\$0\.00/);
        }
        const path = await shotPath(d.name);
        if (path) await page.screenshot({ path, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
