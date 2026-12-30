import { afterAll, describe, expect, it } from "vitest";
import { API, launch, startVite, stubApi } from "./real-page";

// BOS-4167: a wiki page named on a decision card opens in one click, and a ticket number inside a page name is
// never a ticket. This drives the real Decisions page in a headless browser with three live states seeded:
//  1. the Boss Man "is done" report card (page named as [[slug]] with a folder),
//  2. an agent's own card naming a page with [[slug]],
//  3. an old card whose page is plain "(page <slug>)" text.
// It checks the page link points at the page (and not at a ticket), no ticket link comes from inside the slug, and
// nothing scrolls sideways; screenshots at the owner's laptop width and 380 px land in BOSSMAN_SCRATCH.
// Skipped, not failed, where no browser or Vite is installed (the runner and CI have both).

const browser = await launch();
const server = browser ? await startVite() : null;
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

const COMPANY = "c1";
const SLUG = "engineering/bos-3455-where-the-253-gb-on-the-data-disk-goes";
const now = Date.now();
const base = {
  companyId: COMPANY,
  kind: "info",
  tier: "owner",
  createdAt: new Date(now - 3_600_000).toISOString(),
  companyName: "Boss Man Co",
  agentName: "Boss Man",
  blocks: [],
  score: 0,
  parts: { blocking: 0, urgency: 0, age: 0, liveRun: 0 },
  reasons: [],
  ageReason: "",
  dueDate: null,
};
const doneCard = {
  ...base,
  id: "d-done",
  question: `BOS-3455 "Where the 253 GB on the data disk goes" is done.\n\nThe report: [Where the 253 GB on the data disk goes](#/wiki/${COMPANY}/${SLUG}).`,
  options: ["Got it", "Ask a question"],
  recommendedOption: "Got it",
  about: [{ ticketId: "t3455", ref: "BOS-3455", title: "Where the 253 GB on the data disk goes" }],
  refs: { "BOS-3455": { ticketId: "t3455", ref: "BOS-3455", title: "Where the 253 GB on the data disk goes" } },
};
const agentCard = {
  ...base,
  id: "d-agent",
  kind: "question",
  agentName: "Brains",
  question: "The plan is written up on [[engineering/architecture/plans]]. Shall I go ahead?",
  options: ["Go ahead", "Wait"],
  recommendedOption: "Go ahead",
  about: [],
  context: { type: "question" },
};
const oldCard = {
  ...base,
  id: "d-old",
  question: `BOS-3455 "Where the 253 GB on the data disk goes" is done. The report: "Where the 253 GB on the data disk goes" (page ${SLUG}).`,
  options: ["Got it"],
  recommendedOption: "Got it",
  about: [{ ticketId: "t3455", ref: "BOS-3455", title: "Where the 253 GB on the data disk goes" }],
  refs: { "BOS-3455": { ticketId: "t3455", ref: "BOS-3455", title: "Where the 253 GB on the data disk goes" } },
};

const answeredCard = {
  id: "d-answered",
  companyId: COMPANY,
  question: `BOS-3455 "Where the 253 GB on the data disk goes" is done.\n\nThe report: [Where the 253 GB on the data disk goes](#/wiki/${COMPANY}/${SLUG}).`,
  status: "answered",
  answer: "Got it",
  by: "owner",
  byName: null,
  companyName: "Boss Man Co",
  note: null,
  at: new Date(now - 1_800_000).toISOString(),
  askedAt: new Date(now - 3_600_000).toISOString(),
  ticket: null,
  kind: "question",
};
const api = {
  ...API,
  "/api/decisions": [doneCard, agentCard, oldCard],
  "/api/decisions/tally": { open: 3, waiting: 3 },
  "/api/decisions/answered": { items: [answeredCard], next: null },
  "/api/decisions/can-take-back": { ids: [] },
};

const SIZES = [
  { name: "laptop-1550", width: 1550, height: 900, hasTouch: false },
  { name: "phone-380", width: 380, height: 760, hasTouch: true },
];

describe.skipIf(!browser || !server)("BOS-4167 wiki page links on decision cards, in a real browser", () => {
  for (const s of SIZES) {
    it(`${s.name}: the page link opens the page, and no ticket link comes from inside the slug`, async () => {
      const page = await browser!.newPage({ viewport: { width: s.width, height: s.height }, deviceScaleFactor: 2, hasTouch: s.hasTouch, isMobile: s.hasTouch });
      try {
        await stubApi(page, api);
        await page.goto(`${server!.resolvedUrls.local[0]}#/decisions`, { waitUntil: "domcontentloaded", timeout: 60_000 });
        await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => undefined);
        await page.waitForSelector("a[href^='#/wiki/']", { timeout: 30_000 });
        const links = (await page.evaluate(() => [...document.querySelectorAll("a")].map((a) => ({ href: a.getAttribute("href") ?? "", text: (a as HTMLElement).innerText })))) as Array<{ href: string; text: string }>;
        const hrefs = links.map((l) => l.href);
        const dir = process.env.BOSSMAN_SCRATCH;
        if (dir) await page.screenshot({ path: `${dir}/bos-4167-${s.name}.png`, fullPage: true });
        // The report card's page title is the link (not its address); the agent card's page opens too.
        expect(links.find((l) => l.text === "Where the 253 GB on the data disk goes")?.href).toBe(`#/wiki/${COMPANY}/${SLUG}`);
        expect(hrefs).toContain(`#/wiki/${COMPANY}/${SLUG}`);
        expect(links.find((l) => l.text === `(page ${SLUG})`)?.href).toBe(`#/wiki/${COMPANY}/${SLUG}`);
        expect(hrefs).toContain(`#/wiki/${COMPANY}/engineering/architecture/plans`);
        expect(await page.evaluate(() => document.body.innerText)).not.toContain(`](#/wiki/`);
        // The only ticket link is the real BOS-3455 reference; nothing links "bos-3455" read out of the slug.
        const ticketHrefs = (hrefs as string[]).filter((h) => h.startsWith("#/tickets/"));
        expect(new Set(ticketHrefs)).toEqual(new Set(["#/tickets/t3455"]));
        // A page link never lands on a ticket address built from its slug.
        expect(hrefs).not.toContain(`#/wiki/${COMPANY}/engineering/t3455`);
        // Nothing makes the page scroll sideways on a phone or a laptop.
        const sideways = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
        expect(sideways).toBe(false);
        // The answered row shows the page title as words, never the Markdown address or company id.
        await page.locator("[data-testid='answered-list'] summary").click();
        await page.waitForSelector("[data-answered-row]", { timeout: 30_000 });
        const answeredText = (await page.locator("[data-answered-row]").first().innerText()) as string;
        expect(answeredText).toContain("Where the 253 GB on the data disk goes");
        expect(answeredText).not.toContain("](#/wiki/");
        expect(answeredText).not.toContain(`#/wiki/${COMPANY}/`);
        if (dir) await page.screenshot({ path: `${dir}/bos-4167-answered-${s.name}.png`, fullPage: true });
      } finally {
        await page.close();
      }
    }, 60_000);
  }
});
