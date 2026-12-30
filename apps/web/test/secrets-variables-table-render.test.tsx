import { afterAll, describe, expect, it } from "vitest";
import { API, launch, startVite, stubApi, type Page } from "./real-page";

// BOS-5171: Settings → Secrets variables table on a phone. Mounts the real Settings → Secrets page
// (Vite + the real styles.css) in Playwright's Chromium with seeded grants covering every row state: every agent with
// "(limit to some)", only named agents, a deploy target, an end date and "No end date". At 390px
// no word breaks in the middle (including "(limit to some)"), the page does not scroll sideways,
// every control in a row can be reached and pressed, and at 1440px the table is unchanged.
// Skipped, not failed, where no browser or Vite is installed.

const iso = new Date().toISOString();
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

const agent = (id: string, name: string) => ({
  id,
  name,
  role: "worker",
  status: "idle",
  agentKind: "claude",
  companyId: "c1",
  model: "opus",
  fundingSourceId: null,
  paused: false,
  starred: false,
  duty: "Builds",
  instructions: "",
  funding: null,
  fundingKind: null,
  retiredAt: null,
  current: null,
  openTickets: 0,
  pa: null,
  month: { costMicros: 1000, runs: 1, tokens: 10 },
});

const agents = [
  agent("a1", "Parsley - Web Developer"),
  agent("a2", "Bungle - Web Developer"),
  agent("a3", "Bramble - Background Developer"),
];

const company = { id: "c1", name: "Boss Man Co", mission: null, paused: false, ticketPrefix: "BOS", nextTicketNumber: 12, agents, projects: [] };

const grants = [
  { id: "g1", envName: "GIT_TOKEN", secretId: "s1", secretName: "Boss Man Co Git token", hint: "Y1S4", deployTargetId: null, agentIds: [], expiresAt: day(40), access: "runner" },
  { id: "g2", envName: "CLAUDE_CODE_OAUTH_TOKEN", secretId: "s2", secretName: "Boss Man Co Claude token", hint: "••••1234", deployTargetId: null, agentIds: ["a1", "a2", "a3"], expiresAt: null, access: "commands" },
  { id: "g3", envName: "GITHUB_WATCH_TOKEN", secretId: "s3", secretName: "Boss Man Co watcher", hint: null, deployTargetId: "d1", agentIds: ["a2"], expiresAt: day(90), access: "server" },
];
const deployTargets = [{ id: "d1", name: "Production" }];
const secretsList = [
  { id: "s1", name: "Boss Man Co Git token", kind: "generic", hint: "Y1S4", version: 1, createdAt: iso, updatedAt: iso, expiresAt: day(40) },
  { id: "s2", name: "Boss Man Co Claude token", kind: "claude_oauth_token", hint: "••••1234", version: 1, createdAt: iso, updatedAt: iso, expiresAt: null },
  { id: "s3", name: "Boss Man Co watcher", kind: "generic", hint: null, version: 1, createdAt: iso, updatedAt: iso, expiresAt: day(90) },
];
const accessLog = { entries: [], summary: { total: 0, byCompany: [], byPurpose: { run: 0, deploy: 0, merge: 0, other: 0 }, perDay: new Array(30).fill(0) } };

const api: Record<string, unknown> = {
  ...API,
  "/api/companies": [company],
  "/api/companies/c1/grants": grants,
  "/api/companies/c1/deploy-targets": deployTargets,
  "/api/secrets": secretsList,
  "/api/secrets/s1/grants": [],
  "/api/secrets/s2/grants": [],
  "/api/secrets/s3/grants": [],
  "/api/secrets/s1/access-log": accessLog,
  "/api/secrets/s2/access-log": accessLog,
  "/api/secrets/s3/access-log": accessLog,
  "/api/secrets/check": { problems: [], live: null },
  "/api/companies/c1/check-claude": { ok: true, message: "Claude accepted it." },
  "/api/notifications/unseen": { count: 0 },
};

const browser = await launch();
const server = await startVite();
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

const scratch = process.env.BOSSMAN_SCRATCH;
const tag = process.env.BOSSMAN_SHOT_TAG ?? "after";

type Breaks = {
  pageOverflow: number;
  cardOverflow: number;
  brokenWords: { word: string; lines: number }[];
  summaryText: string;
  summaryTextTop: number;
  spanGap: number;
  cellInset: number;
  stacked: boolean;
  accessLines: { text: string; followsKey: boolean; inside: boolean }[];
  controls: { name: string; left: number; right: number; top: number; bottom: number; width: number; height: number; inside: boolean; hit: boolean; hitTag: string }[];
};

const read = (): Breaks => {
  const card = document.querySelector('section[aria-labelledby="creds-h"]') as HTMLElement;
  const cardBox = card.getBoundingClientRect();
  const cardStyle = getComputedStyle(card);
  const innerLeft = cardBox.left + parseFloat(cardStyle.borderLeftWidth) + parseFloat(cardStyle.paddingLeft);
  const innerRight = cardBox.right - parseFloat(cardStyle.borderRightWidth) - parseFloat(cardStyle.paddingRight);
  let contentRight = -Infinity;
  let contentLeft = Infinity;
  for (const el of card.querySelectorAll("*")) {
    const b = el.getBoundingClientRect();
    if (b.width > 0) {
      contentRight = Math.max(contentRight, b.right);
      contentLeft = Math.min(contentLeft, b.left);
    }
  }
  const table = card.querySelector("table") as HTMLElement;
  const brokenWords: { word: string; lines: number }[] = [];
  const walker = document.createTreeWalker(table.querySelector("tbody")!, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const text = n.textContent ?? "";
    for (const m of text.matchAll(/\S+/g)) {
      const word = m[0];
      const range = document.createRange();
      range.setStart(n, m.index);
      range.setEnd(n, m.index + word.length);
      const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0);
      const tops = [...new Set(rects.map((r) => Math.round(r.top)))];
      if (tops.length > 1) brokenWords.push({ word, lines: tops.length });
    }
  }
  const summary = table.querySelector("tbody summary") as HTMLElement | null;
  const firstTd = table.querySelector("tbody td") as HTMLElement | null;
  const wrap = table.closest(".table-wrap") as HTMLElement;
  const wrapBox = wrap.getBoundingClientRect();
  const wrapStyle = getComputedStyle(wrap);
  const wrapInnerLeft = wrapBox.left + parseFloat(wrapStyle.borderLeftWidth);
  const accessLines = [...table.querySelectorAll<HTMLElement>('[data-testid^="grant-access-line-"]')].map((line) => {
    const bounds = line.getBoundingClientRect();
    const key = line.dataset.testid?.replace("grant-access-line-", "") ?? "";
    return {
      text: line.textContent?.trim() ?? "",
      followsKey: line.closest("tr")?.previousElementSibling?.querySelector("td")?.textContent === key,
      inside: bounds.left >= innerLeft - 0.5 && bounds.right <= innerRight + 0.5,
    };
  });
  const cellInset = Math.min(
    ...[...table.querySelectorAll("tbody td")].map((td) => td.getBoundingClientRect().left - wrapInnerLeft),
  );
  // The fold's triangle (::marker) and its first text sit on one line: the text starts at the top of the summary's
  // content box, not below an orphaned marker line. The text node ends with a space before the "(…)" span; in a
  // block summary that space stays visible, while a flex summary drops it or wraps the span underneath.
  let summaryTextTop = Number.NaN;
  let spanGap = -1;
  if (summary) {
    const ss = getComputedStyle(summary);
    const sb = summary.getBoundingClientRect();
    const textNode = document.createTreeWalker(summary, NodeFilter.SHOW_TEXT).nextNode();
    const text = textNode?.textContent ?? "";
    const wordMatch = text.match(/\S/);
    if (textNode && wordMatch) {
      const wordEnd = text.trimEnd().length;
      const firstChar = document.createRange();
      firstChar.setStart(textNode, wordMatch.index ?? 0);
      firstChar.setEnd(textNode, (wordMatch.index ?? 0) + 1);
      const firstRect = firstChar.getClientRects()[0];
      if (firstRect) summaryTextTop = firstRect.top - (sb.top + parseFloat(ss.paddingTop));
      const span = summary.querySelector("span.muted");
      const beforeSpan = document.createRange();
      beforeSpan.setStart(textNode, 0);
      beforeSpan.setEnd(textNode, wordEnd);
      const rects = Array.from(beforeSpan.getClientRects()).filter((r) => r.width > 0);
      if (span && rects.length) {
        const spanRect = span.getBoundingClientRect();
        const lastRect = rects[rects.length - 1]!;
        const sameLine = Math.abs((spanRect.top + spanRect.bottom) / 2 - (lastRect.top + lastRect.bottom) / 2) < 6;
        spanGap = sameLine ? spanRect.left - lastRect.right : -1;
      }
    }
  }
  const controls = [...table.querySelectorAll("button, summary, input, select, a[href]")]
    .filter((el) => {
      const d = el.closest("details");
      if (d && !d.open && el.tagName !== "SUMMARY") return false;
      return (el as HTMLElement).offsetParent !== null;
    })
    .map((el) => {
      (el as HTMLElement).scrollIntoView({ block: "center", inline: "nearest" });
      const b = el.getBoundingClientRect();
      const cx = b.left + b.width / 2;
      const cy = b.top + b.height / 2;
      const hitEl = document.elementFromPoint(cx, cy) as Element | null;
      return {
        name: (el.getAttribute("aria-label") || (el.tagName === "INPUT" ? el.closest("label")?.textContent : "") || el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 60),
        left: b.left,
        right: b.right,
        top: b.top,
        bottom: b.bottom,
        width: b.width,
        height: b.height,
        inside: b.left >= 0 && b.right <= window.innerWidth + 0.5 && b.left >= innerLeft - 0.5 && b.right <= innerRight + 0.5,
        hit: !!hitEl && (hitEl === el || el.contains(hitEl) || hitEl.contains(el)),
        hitTag: hitEl ? `${hitEl.tagName}.${hitEl.className}:${(hitEl.textContent ?? "").trim().slice(0, 20)}` : "none",
      };
    });
  return {
    pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    cardOverflow: Math.max(contentRight - innerRight, innerLeft - contentLeft),
    brokenWords,
    summaryText: (summary?.textContent ?? "").replace(/\s+/g, " ").trim(),
    summaryTextTop,
    spanGap,
    cellInset,
    stacked: !!firstTd && getComputedStyle(firstTd).display !== "table-cell",
    accessLines,
    controls,
  };
};

async function open(width: number, height: number): Promise<Page> {
  const page = (await browser!.newPage({ viewport: { width, height }, deviceScaleFactor: width <= 640 ? 2 : 1, hasTouch: width <= 640, isMobile: width <= 640 })) as Page;
  await stubApi(page, api);
  const ready = page.waitForResponse((r: any) => new URL(r.url()).pathname === "/api/companies/c1/grants", { timeout: 25_000 });
  await page.goto(`${server!.resolvedUrls.local[0]}#/settings/c1/secrets`, { waitUntil: "domcontentloaded", timeout: 60_000 });
  await ready;
  await page.waitForSelector('section[aria-labelledby="creds-h"] table tbody tr', { timeout: 15_000 });
  return page;
}

describe.skipIf(!browser || !server)("Settings → Secrets variables table on a phone (BOS-5171)", () => {
  for (const width of [390, 1440]) {
    it(`${width}px: no word breaks mid-word, no sideways scroll, and screenshots are saved`, async () => {
      const page = await open(width, width <= 640 ? 844 : 900);
      try {
        const errors: string[] = [];
        page.on("pageerror", (e: Error) => errors.push(e.message));
        let m: Breaks = await page.evaluate(read);
        if (scratch) await page.screenshot({ path: `${scratch}/secrets-variables-${tag}-${width}.png`, fullPage: true });
        expect(m.pageOverflow, "the page does not scroll sideways").toBeLessThanOrEqual(0);
        expect(m.brokenWords, "no word breaks in the middle").toEqual([]);
        expect(m.cardOverflow, "nothing crosses the card's content edge").toBeLessThanOrEqual(0.5);
        expect(m.summaryText).toContain("(limit to some)");
        expect(m.accessLines, "each key has its access line directly below it, inside the card").toHaveLength(grants.length);
        expect(m.accessLines.every((line) => line.text.length > 0 && line.followsKey && line.inside)).toBe(true);
        if (width <= 640) {
          expect(m.stacked, "on a phone the rows stack instead of squeezing into a table").toBe(true);
          expect(m.cellInset, "labels and values are inset from the table wrap's left border").toBeGreaterThanOrEqual(8);
          expect(m.summaryTextTop, "the fold triangle and its first text share one line").toBeLessThanOrEqual(8);
          expect(m.spanGap, "a visible space separates the text from the (…) span").toBeGreaterThanOrEqual(2);
          expect(m.controls.length).toBeGreaterThan(0);
          for (const c of m.controls) {
            expect(c.width, `${c.name} has a width`).toBeGreaterThan(0);
            expect(c.height, `${c.name} has a height`).toBeGreaterThan(0);
            expect(c.inside, `${c.name} sits inside the phone screen and card`).toBe(true);
            expect(c.hit, `${c.name} can be hit at its centre (hit ${c.hitTag} at ${c.left},${c.right})`).toBe(true);
          }
          // The expanded agents fold keeps its controls reachable too.
          await page.locator('section[aria-labelledby="creds-h"] table tbody tr').first().locator("summary").click();
          m = await page.evaluate(read);
          expect(m.brokenWords, "no word breaks with the agents fold open").toEqual([]);
          expect(m.cellInset, "labels and values stay inset with the agents fold open").toBeGreaterThanOrEqual(8);
          expect(m.summaryTextTop, "the fold triangle and its first text stay on one line when open").toBeLessThanOrEqual(8);
          expect(m.spanGap, "the visible space before the (…) span stays when open").toBeGreaterThanOrEqual(2);
          expect(m.controls.some((c) => c.name.startsWith("Save")), "the open fold shows its Save").toBe(true);
          expect(m.controls.filter((c) => /^(Parsley|Bungle|Bramble)/.test(c.name)).length, "the open fold shows its checkboxes").toBeGreaterThanOrEqual(3);
          for (const c of m.controls) {
            expect(c.inside, `${c.name} sits inside the phone screen and card`).toBe(true);
            expect(c.hit, `${c.name} can be hit at its centre (hit ${c.hitTag} at ${c.left},${c.right})`).toBe(true);
          }
          if (scratch) await page.screenshot({ path: `${scratch}/secrets-variables-${tag}-${width}-open.png`, fullPage: true });
        } else {
          expect(m.stacked, "on a laptop the table stays a table").toBe(false);
        }
        expect(errors).toEqual([]);
      } finally {
        await page.close();
      }
    });
  }

  it("390px: every control in the table's rows can be pressed", async () => {
    const page = await open(390, 844);
    try {
      page.on("dialog", (d: any) => void d.accept());
      const rows = page.locator('section[aria-labelledby="creds-h"] table tbody tr:not(.credentials-access-row)');
      const count = await rows.count();
      expect(count).toBe(3);
      for (let i = 0; i < count; i++) {
        const row = rows.nth(i);
        const env = (await row.locator("td").first().innerText()).trim();
        // Agents fold: open it, tick an agent and save.
        await row.locator("summary").click();
        await expect(row.locator("details").evaluate((d: HTMLDetailsElement) => d.open)).resolves.toBe(true);
        const box = row.locator("input[type=checkbox]").first();
        const was = await box.isChecked();
        await box.click();
        await expect(box.isChecked()).resolves.toBe(!was);
        const put = page.waitForRequest((r: any) => r.method() === "PUT" && /\/api\/grants\/g\d+\/agents/.test(r.url()), { timeout: 15_000 });
        await row.getByRole("button", { name: /^Save agents for / }).click();
        await put;
        // Check button for this row.
        const check = row.getByRole("button", { name: env === "CLAUDE_CODE_OAUTH_TOKEN" ? "Check with Claude" : "Check", exact: true });
        const post = page.waitForRequest((r: any) => r.method() === "POST" && (/\/(?:secrets\/(?:check|s\d+\/check)|check-claude)$/.test(new URL(r.url()).pathname)), { timeout: 15_000 });
        await check.click();
        await post;
        // Remove button for this row.
        const del = page.waitForRequest((r: any) => r.method() === "DELETE" && /\/api\/grants\/g\d+$/.test(new URL(r.url()).pathname), { timeout: 15_000 });
        await row.getByRole("button", { name: new RegExp(`^Remove ${env} from `) }).click();
        await del;
      }
    } finally {
      await page.close();
    }
  });
});
