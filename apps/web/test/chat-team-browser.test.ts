// @vitest-environment node
// BOS-2490: Chat's "Find a teammate" box and "Unread only" switch, rendered in a real browser through Vite with
// made-up threads. Every state is covered: the plain list, a role match, Unread only, and "No one matches" with its
// Clear link; then the same box on a phone, where the list is what opens first (`data-picked="no"`). The open
// conversation is checked to stay put while the list narrows. Screenshots of each state go to BOSSMAN_SCRATCH.
// Skipped, not failed, where no browser or Vite is installed.
import { mkdirSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { API, launch, startVite, stubApi, type Page } from "./real-page";

const browser = await launch();
const server = browser ? await startVite() : null;
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

const reply = (text: string) => ({ role: "assistant", text, createdAt: "2026-11-24T14:00:00Z" });
// The fixture company is c1. a1 is the open conversation (Radagast), and two others have a new reply.
const threads = [
  { id: "a1", name: "Radagast", role: "ceo", duty: null, state: "idle", last: null },
  { id: "a2", name: "Bungle", role: "worker", duty: null, state: "idle", last: reply("The box is built.") },
  { id: "a3", name: "Yaffle", role: "worker", duty: null, state: "idle", last: reply("Sent it back to you.") },
  { id: "a4", name: "Kit", role: "worker", duty: null, state: "idle", last: null },
  { id: "a5", name: "Zippy", role: "manager", duty: null, state: "idle", last: null },
];
const api = {
  ...API,
  "/api/companies/c1/chat/threads": threads,
  "/api/companies/c1/chat": { agentId: "a1", state: "idle", items: [{ id: "m1", role: "assistant", text: "Morning. What do you need?", createdAt: "2026-11-24T09:00:00Z" }] },
};

const open = async (width: number, height: number, touch: boolean, hash: string) => {
  const page = await browser!.newPage({ viewport: { width, height }, hasTouch: touch, isMobile: touch });
  await stubApi(page, api);
  await page.goto(`${server!.resolvedUrls.local[0]}${hash}`, { waitUntil: "networkidle" });
  // A thread may be open, in which case the team list is hidden on a phone; wait for the panel that shows instead.
  await page
    .waitForFunction(
      () => !!document.querySelector(".messenger-list ul li a") || !!document.querySelector(".messenger-chat"),
      undefined,
      { timeout: 15_000 },
    )
    .catch(async (e: Error) => {
      const text = await page.evaluate(() => document.body.innerText);
      throw new Error(`${e.message}\nPage text: ${text.slice(0, 600)}`);
    });
  return page;
};
const names = (page: Page): Promise<string[]> =>
  page.$$eval(".messenger-list ul li a .name", (els: Element[]) => els.map((e) => (e.textContent ?? "").replace(/\s+/g, " ").trim()));
const shots = process.env.BOSSMAN_SCRATCH;
const shot = async (page: Page, name: string) => {
  if (!shots) return;
  try {
    mkdirSync(shots, { recursive: true });
    await page.screenshot({ path: path.join(shots, `${name}.png`) });
  } catch {
    /* a screenshot is not the test */
  }
};

describe.skipIf(!browser || !server)("BOS-2490 Chat team list filter in a real browser", () => {
  it("desktop: filters by name or role, Unread only, No one matches with Clear, and the open conversation stays", async () => {
    const page = await open(1280, 900, false, "#/chat/c1/a1");
    try {
      expect(await names(page)).toEqual(["Radagast CEO", "Bungle Worker", "Yaffle Worker", "Kit Worker", "Zippy Manager"]);
      await shot(page, "bos-2490-desktop-1-default");

      const box = page.getByRole("searchbox", { name: "Find a teammate" });
      await box.fill("man");
      await page.waitForFunction(() => document.querySelectorAll(".messenger-list ul li a").length === 1);
      expect(await names(page)).toEqual(["Zippy Manager"]);
      expect(await page.textContent(".messenger-head h2")).toBe("Radagast");
      await shot(page, "bos-2490-desktop-2-role-match");

      await box.fill("");
      await page.getByRole("switch", { name: "Unread only" }).click();
      await page.waitForFunction(() => document.querySelectorAll(".messenger-list ul li a").length === 2);
      expect(await names(page)).toEqual(["Bungle Worker", "Yaffle Worker"]);
      await shot(page, "bos-2490-desktop-3-unread-only");

      await box.fill("zzz");
      await page.waitForSelector(".team-none", { timeout: 15_000 });
      expect(await page.textContent(".team-none")).toContain("No one matches");
      expect(await page.textContent(".messenger-head h2")).toBe("Radagast");
      await shot(page, "bos-2490-desktop-4-no-match");

      await page.getByRole("button", { name: "Clear", exact: true }).click();
      await page.waitForFunction(() => document.querySelectorAll(".messenger-list ul li a").length === 5);
      expect(await box.inputValue()).toBe("");
      expect(await page.isChecked('input[role="switch"]')).toBe(false);
      const overflow = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
      expect(overflow.sw, JSON.stringify(overflow)).toBeLessThanOrEqual(overflow.cw);
    } finally {
      await page.close();
    }
  });

  it("phone: the box sits above the list, which is what opens first", async () => {
    const page = await open(390, 844, true, "#/chat/c1");
    try {
      expect(await page.getAttribute(".messenger", "data-picked")).toBe("no");
      const above = await page.evaluate(() => {
        const find = document.querySelector(".team-find")!.getBoundingClientRect();
        const list = document.querySelector(".messenger-list ul")!.getBoundingClientRect();
        return find.bottom <= list.top;
      });
      expect(above).toBe(true);
      const box = page.getByRole("searchbox", { name: "Find a teammate" });
      await box.fill("quiet");
      await page.waitForSelector(".team-none", { timeout: 15_000 });
      expect(await page.textContent(".team-none")).toContain("No one matches");
      await shot(page, "bos-2490-phone-1-no-match");
      await page.getByRole("button", { name: "Clear", exact: true }).click();
      await page.waitForFunction(() => document.querySelectorAll(".messenger-list ul li a").length === 5);
      await page.getByRole("switch", { name: "Unread only" }).click();
      await page.waitForFunction(() => document.querySelectorAll(".messenger-list ul li a").length === 2);
      expect(await names(page)).toEqual(["Bungle Worker", "Yaffle Worker"]);
      await shot(page, "bos-2490-phone-2-unread-only");
      const overflow = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
      expect(overflow.sw, JSON.stringify(overflow)).toBeLessThanOrEqual(overflow.cw);
    } finally {
      await page.close();
    }
  });
});

// BOS-3629: the axe-core walk found two in-page `search` regions with no distinct names at 1667 px (the team
// filter and the in-conversation find bar), and no level-one heading on a phone (the page title is hidden).
// This mounts the real app at the owner's foldable width and a 380 px phone, checks each search region has its
// own aria-label, and that each width has exactly one h1 (the page's "Chat" title, kept visually hidden on a phone).
describe.skipIf(!browser || !server)("BOS-3629 Chat landmarks and one h1", () => {
  const searchLabels = (page: Page): Promise<(string | null)[]> =>
    page.$$eval('[role="search"]', (els: Element[]) => els.map((e) => e.getAttribute("aria-label")));
  // Headings a screen reader would count: in the accessibility tree. `checkVisibility` follows ancestors, so a
  // page title hidden with display:none on its wrapper drops out, while a visually hidden (sr-only) h1 stays in
  // (it is absolute, not display:none), which is exactly what the page exposes at the measured width.
  const h1s = (page: Page): Promise<string[]> =>
    page.$$eval("h1", (els: Element[]) =>
      els
        .filter((e) => !(e as HTMLElement).closest('[aria-hidden="true"]') && (e as HTMLElement).checkVisibility())
        .map((e) => (e.textContent ?? "").trim()),
    );

  it("1667 px: each search region has a distinct aria-label, and the page has one h1", async () => {
    const page = await open(1667, 724, true, "#/chat/c1/a1");
    try {
      const labels = await searchLabels(page);
      expect(labels).toHaveLength(2);
      expect(labels.every((l) => !!l)).toBe(true);
      expect(new Set(labels).size).toBe(labels.length);
      expect(labels).toEqual(expect.arrayContaining(["Search the team", "Search this conversation"]));
      const heads = await h1s(page);
      expect(heads).toEqual(["Chat"]);
      await shot(page, "bos-3629-1667-1-default");
    } finally {
      await page.close();
    }
  });

  it("380 px with a conversation open: one h1, and the in-conversation search region is named", async () => {
    const page = await open(380, 800, true, "#/chat/c1/a1");
    try {
      expect(await page.getAttribute(".messenger", "data-picked")).toBe("yes");
      const heads = await h1s(page);
      expect(heads).toEqual(["Chat"]);
      // The visible heading stays the agent name (h2); the page title is visually hidden but still an h1.
      expect(await page.textContent(".messenger-head h2")).toBe("Radagast");
      const labels = await searchLabels(page);
      expect(new Set(labels).size).toBe(labels.length);
      expect(labels).toEqual(expect.arrayContaining(["Search this conversation"]));
      await shot(page, "bos-3629-380-1-thread");
    } finally {
      await page.close();
    }
  });

  it("380 px on the team list: one h1 and a named search region even with no conversation picked", async () => {
    const page = await open(380, 800, true, "#/chat/c1");
    try {
      expect(await page.getAttribute(".messenger", "data-picked")).toBe("no");
      const heads = await h1s(page);
      expect(heads).toEqual(["Chat"]);
      expect(await searchLabels(page)).toEqual(expect.arrayContaining(["Search the team"]));
      await shot(page, "bos-3629-380-2-team-list");
    } finally {
      await page.close();
    }
  });

  // The ticket's acceptance criteria name 390 px for page-has-heading-one, so check exactly that width too.
  it("390 px (criterion width): one h1 with a conversation open", async () => {
    const page = await open(390, 844, true, "#/chat/c1/a1");
    try {
      expect(await page.getAttribute(".messenger", "data-picked")).toBe("yes");
      expect(await h1s(page)).toEqual(["Chat"]);
    } finally {
      await page.close();
    }
  });
});
