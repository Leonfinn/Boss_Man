import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { CHATGPT_BLOCKED_WORDS, CHATGPT_LOST, CHATGPT_REASON_WORDS, type ChatgptBlocked, type ChatgptRunner } from "@boss-man/shared";
import { ChatgptAccountView } from "../src/components/ChatgptAccount";
import { contentEdgeProblems } from "./content-edge";

// BOS-4885: an OpenAI subscription's card signs in with ChatGPT. This renders the real part with the real styles.css in a headless
// browser at the owner's two devices and a phone, in the states the owner meets, and measures that the box is wide enough to paste
// a long address into and that nothing runs off the card, with a long email and the longest sentences.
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
const scratch = process.env.BOSSMAN_SCRATCH;

/** Names and emails are the owner's to choose: one with no place to break, at 60 characters. */
const UNBROKEN = "x".repeat(60);
const now = new Date().toISOString();
const runner = (over: Partial<ChatgptRunner>): ChatgptRunner => ({
  companyId: "c1", companyName: "App Co", state: "signed_out", words: null, email: null, consentAt: null, renewedAt: null, readAt: null, otherAccount: null, blocked: null, ...over,
});
const had = { email: "a.really.long.made.up.name.for.the.owner@subdomain.example.com", consentAt: now, renewedAt: now, readAt: now };
/** Every sentence a runner's state or a stopped sign-in can put on the card, each on a card of its own. */
const everySentence = Object.fromEntries([
  ...Object.entries({ ...CHATGPT_REASON_WORDS, lost: CHATGPT_LOST }).map(([k, words]) => [`why-${k}`, [runner({ state: "sign_in_again", words, ...had })]] as const),
  ...(["signed_out", "signed_in"] as const).flatMap((state) => (Object.keys(CHATGPT_BLOCKED_WORDS) as ChatgptBlocked[]).map((blocked) => [`${state}-${blocked}`, [runner({ state, blocked, ...(state === "signed_in" ? had : {}) })]] as const)),
]);

const states = {
  ...everySentence,
  first: [runner({})],
  waiting: [runner({})],
  "signed-in": [runner({ state: "signed_in", ...had })],
  companies: [runner({ state: "signed_in", ...had }), runner({ companyId: "c2", companyName: "A company with a rather long name", otherAccount: "The other ChatGPT account" })],
  unbroken: [runner({ companyName: UNBROKEN, state: "signed_in", ...had, email: `${UNBROKEN}@example.com` }), runner({ companyId: "c2", companyName: UNBROKEN, otherAccount: UNBROKEN })],
  none: [],
} satisfies Record<string, ChatgptRunner[]>;
const link = { url: "https://auth.example.com/authorize?state=made-up", expiresAt: now };
const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main"><div class="grid-cards">${Object.entries(states)
  .map(([name, runners]) => `<section class="card source-card" data-state="${name}">${renderToStaticMarkup(<ChatgptAccountView sourceId={name} runners={runners} startLink={name === "waiting" ? link : null} />)}</section>`)
  .join("")}</div></main></body></html>`;

const read = () =>
  [...document.querySelectorAll<HTMLElement>("section.source-card")].map((el) => {
    for (const d of el.querySelectorAll("details")) d.open = true;
    const box = el.getBoundingClientRect();
    const inside = (n: Element) => {
      const r = n.getBoundingClientRect();
      return r.left >= box.left - 0.5 && r.right <= box.right + 0.5;
    };
    const input = el.querySelector<HTMLInputElement>("form input");
    const tick = el.querySelector<HTMLInputElement>("input[type=checkbox]");
    const tickText = tick?.closest("label") ?? null;
    return {
      state: el.dataset.state,
      text: el.innerText,
      buttons: [...el.querySelectorAll("button")].map((b) => b.textContent?.trim()),
      strays: [...el.querySelectorAll("button, input, a, span, li, label")].filter((n) => !inside(n)).map((n) => n.textContent),
      overflow: el.scrollWidth - el.clientWidth,
      inputWidth: input?.getBoundingClientRect().width ?? null,
      // The tick box keeps its own size beside a sentence that wraps.
      tick: tick && tickText ? { width: tick.getBoundingClientRect().width, height: tick.getBoundingClientRect().height, rowHeight: tickText.getBoundingClientRect().height } : null,
    };
  });

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("the ChatGPT sign-in on a funding card in a real browser (BOS-4885)", () => {
  for (const { name, ...opts } of devices) {
    it(`${name}: every state fits its card, and the paste box is wide enough`, async () => {
      const page = await browser!.newPage(opts);
      try {
        await page.setContent(html, { waitUntil: "load" });
        const cards = await page.evaluate(read);
        const card = (state: string) => cards.find((c) => c.state === state)!;
        expect(await page.evaluate(contentEdgeProblems, { boxSelector: "section.source-card" })).toEqual([]);
        for (const c of cards) {
          expect(c.strays, c.state).toEqual([]);
          expect(c.overflow, c.state).toBeLessThanOrEqual(1);
          expect(c.text, c.state).not.toContain("Agents can't use this plan yet.");
        }
        expect(card("first").buttons).toEqual(["Continue with ChatGPT"]);
        expect(card("first").inputWidth).toBeNull();
        expect(card("first").tick!.width).toBeGreaterThanOrEqual(12);
        expect(card("first").tick!.width).toBeLessThanOrEqual(24);
        expect(card("waiting").buttons).toEqual(["Continue with ChatGPT", "Use a different account", "Finish sign-in"]);
        expect(card("waiting").inputWidth!).toBeGreaterThanOrEqual(200);
        expect(card("signed-in").buttons).toEqual(["Check now", "Disconnect"]);
        expect(card("signed-in").text).toContain(had.email);
        for (const [reason, words] of Object.entries(CHATGPT_REASON_WORDS)) {
          expect(card(`why-${reason}`).buttons).toEqual(["Continue with ChatGPT", "Use a different account", "Check now", "Disconnect"]);
          expect(card(`why-${reason}`).text).toContain(words);
        }
        for (const [why, words] of Object.entries(CHATGPT_BLOCKED_WORDS)) expect(card(`signed_out-${why}`).text).toContain(words);
        expect(card("companies").text).toContain("A company with a rather long name");
        if (scratch) await page.screenshot({ path: (await import("node:path")).join(scratch, `funding-chatgpt-${name}.png`), fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
