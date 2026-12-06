import { afterAll, describe, expect, it } from "vitest";
import { API, launch, startVite, stubApi, type Browser, type Server } from "./real-page";

// BOS-3675: the chat message box sat high in the card with a large blank band below it (owner's Brave, 5 Dec; the
// screenshot has no "Chat" heading, so the pop-up window was phone-width). On a phone the open thread's card fills
// the window but its message list was capped at 55dvh, so the list stopped early and the composer floated mid-card
// with the gap under it. The list now fills the card on an open thread. This mounts the real app through Vite, so it
// loads the real apps/web/src/styles.css, and drives playwright's chromium to measure box geometry: at the owner's
// devices (Brave 1667x724, Safari 1550x1611) and a 390px phone, with 4 attachments and at a short 724px window.
// Skipped, not failed, where no browser or Vite is installed. Screenshots go to BOSSMAN_SCRATCH, never the repo.

const browser: Browser | null = await launch();
const server: Server | null = await startVite();
afterAll(async () => { await browser?.close(); await server?.close(); });

const scratch = process.env.BOSSMAN_SCRATCH;
const agent = { id: "a1", name: "Radagast", role: "ceo", status: "idle", agentKind: "ceo", companyId: "c1", model: null, fundingSourceId: null, paused: false, starred: false, duty: null };
const company = { id: "c1", name: "Boss Man Co", mission: null, paused: false, ticketPrefix: "BOS", agents: [agent] };
// The owner's conversation at 15:59 on 5 Dec: two CEO replies, then the owner's message.
const short = [
  { id: "s1", role: "assistant", agentId: "a1", text: "No one is assigned to any of these yet, because the allowance is tight and the merge line is full. Florence's table is on [[product/feature-review-log]].\n\n**Changed in this reply:** nothing.\n\n- task BOS-3370 Host warning wake: done\n- task BOS-3665 Decide which of the review's proposed tickets to open: done\n\nNo changes made in this reply.", createdAt: "2026-12-05T14:58:00.000Z", attachments: [] },
  { id: "s2", role: "owner", agentId: "a1", text: "Merge queue looks stuck", createdAt: "2026-12-05T15:59:00.000Z", attachments: [] },
];
const long = Array.from({ length: 30 }, (_, i) => ({ id: `m${i}`, role: i % 2 ? "agent" : "owner", agentId: "a1", text: `Message number ${i}: a line long enough to wrap onto a second line in the conversation.`, createdAt: new Date(2026, 11, 2, 10, i).toISOString(), attachments: [] }));
const api = (items: unknown[] = short) => ({ ...API, "/api/companies": [company], "/api/companies/c1/chat/threads": [{ id: "a1", name: "Radagast", role: "ceo", duty: null, state: "idle", last: null }], "/api/companies/c1/chat": { agentId: "a1", state: "idle", items, hasMore: false } });

async function open(w: number, h: number, touch: boolean, items: unknown[] = short) {
  const page = await browser!.newPage({ viewport: { width: w, height: h }, deviceScaleFactor: 2, hasTouch: touch, isMobile: touch });
  await stubApi(page, api(items));
  await page.goto(`${server!.resolvedUrls.local[0]}#/chat/c1/a1`, { waitUntil: "networkidle" });
  await page.waitForSelector(".messenger .chat-form textarea", { timeout: 15_000 });
  return page;
}

/** Where the card, the message list and the composer are, the blank band under the composer, and the log's share of the card. */
const measure = (page: any) =>
  page.evaluate(() => {
    const card = document.querySelector(".messenger") as HTMLElement;
    const form = document.querySelector(".messenger .chat-form") as HTMLElement;
    const log = document.querySelector(".messenger .chat-log") as HTMLElement;
    const cb = card.getBoundingClientRect();
    const fb = form.getBoundingClientRect();
    const lb = log.getBoundingClientRect();
    return {
      winH: window.innerHeight,
      cardH: Math.round(cb.height),
      formBottom: Math.round(fb.bottom),
      formTop: Math.round(fb.top),
      logH: Math.round(lb.height),
      // Blank band between the message box and the card's bottom edge, and between the list and the box.
      gapUnderBox: Math.round(cb.bottom - fb.bottom),
      gapUnderList: Math.round(fb.top - lb.bottom),
      pageScroll: document.documentElement.scrollHeight - window.innerHeight,
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  });

/** The claim, as a measurement: the composer sits at the card's bottom (no blank band) and the list takes the card under the head. */
function expectComposerAtBottom(m: ReturnType<typeof measure>, where: string) {
  expect(m.gapUnderBox, `${where}: the message box must reach the card's bottom, not float above a blank band; ${JSON.stringify(m)}`).toBeLessThanOrEqual(24);
  expect(m.gapUnderList, `${where}: the message list must run down to the message box`).toBeLessThanOrEqual(1);
  expect(m.logH, `${where}: the message list must take the card's room, not stop early`).toBeGreaterThan(m.cardH * 0.4);
  expect(m.overflow, `${where}: no sideways scroll`).toBeLessThanOrEqual(1);
}

const devices = [
  { name: "brave-1667x724", w: 1667, h: 724, touch: true },
  { name: "safari-1550x1611", w: 1550, h: 1611, touch: false },
  { name: "phone-390", w: 390, h: 844, touch: true },
];

describe.skipIf(!browser || !server)("chat composer sits at the bottom of the card (BOS-3675)", () => {
  for (const d of devices) {
    it(`${d.name}: the composer is at the card's bottom and the list fills the rest`, async () => {
      const page = await open(d.w, d.h, d.touch);
      try {
        const m = await measure(page);
        if (scratch) await page.screenshot({ path: `${scratch}/bos-3675-after-${d.name}.png` });
        expectComposerAtBottom(m, d.name);
      } finally {
        await page.close();
      }
    });
  }

  it("phone 390 with the owner's long conversation: same", async () => {
    // The gap showed with a short list; a long one must not push the composer out either.
    const page = await open(390, 844, true, long);
    try {
      const m = await measure(page);
      if (scratch) await page.screenshot({ path: `${scratch}/bos-3675-after-phone-390-long.png` });
      expectComposerAtBottom(m, "phone 390 (long)");
      expect(m.pageScroll, "phone 390 (long): the page does not scroll past the window").toBeLessThanOrEqual(1);
    } finally {
      await page.close();
    }
  });

  it("Brave 1667x724 with the window short: the composer stays at the card's bottom", async () => {
    const page = await open(1667, 724, true);
    try {
      const m = await measure(page);
      if (scratch) await page.screenshot({ path: `${scratch}/bos-3675-after-brave-short.png` });
      expectComposerAtBottom(m, "brave 1667x724 (short)");
      expect(m.formBottom, "brave short: the message box is inside the window").toBeLessThanOrEqual(m.winH);
    } finally {
      await page.close();
    }
  });

  it("Brave with 4 attachments on a phone: the box is still at the card's bottom", async () => {
    const page = await open(390, 844, true);
    try {
      // Answer an upload with a fresh image Markdown, so 4 files become 4 thumbnails above the box (BOS-3426).
      let n = 0;
      await page.route("**/api/companies/c1/images", (route: any) =>
        route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ markdown: `![shot ${++n}](/api/ticket-images/00000000-0000-4000-8000-00000000000${n})` }) }).catch(() => {}),
      );
      const input = await page.$(".messenger .chat-form input[type=file]");
      if (input) {
        const png = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f8b0000000049454e44ae426082", "hex");
        await input.setInputFiles([
          { name: "a.png", mimeType: "image/png", buffer: png },
          { name: "b.png", mimeType: "image/png", buffer: png },
          { name: "c.png", mimeType: "image/png", buffer: png },
          { name: "d.png", mimeType: "image/png", buffer: png },
        ]);
        await page.waitForSelector(".messenger .image-previews img", { timeout: 10_000 });
      }
      const m = await measure(page);
      if (scratch) await page.screenshot({ path: `${scratch}/bos-3675-after-phone-attachments.png` });
      expect(m.gapUnderBox, `attachments: no blank band under the box; ${JSON.stringify(m)}`).toBeLessThanOrEqual(24);
      expect(m.formBottom, "attachments: the box is inside the window").toBeLessThanOrEqual(m.winH);
    } finally {
      await page.close();
    }
  });
});
