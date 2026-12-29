import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { contentEdgeProblems } from "./content-edge";
import { API, launch, startVite } from "./real-page";

// BOS-5073: the first-task wizard step at 1440 and 390 px in every state Soo reads: empty,
// filled in (ticked and not ticked), description only, left and come back to, added (ticked and
// not ticked), failed, and with no project. The real app and styles.css load through Vite in
// headless Chromium (Playwright through real-page.ts); the API answers with fixtures. Skipped,
// not failed, where no browser or Vite is installed.
// Besides the states, it measures geometry in the browser: controls and buttons do not overlap,
// button labels stay on one line, every line stays inside the card's padding, and a long project
// or CEO name wraps instead of running off the step.

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

const ceo = { id: "a-ceo", companyId: "c1", name: "Maeve", role: "ceo", agentKind: "claude", model: null, fundingSourceId: null, paused: false, starred: false, duty: null };
const company = { id: "c1", name: "Harbour Studio", mission: null, paused: false, ticketPrefix: "HAR", agents: [ceo] };
const project = { id: "p1", companyId: "c1", name: "Client reports", repoUrl: null, defaultBranch: "main", verifyCommand: null, deepVerifyCommand: null, landing: "merge", gitHost: null, gitApiBase: null, starred: false, ticketCostCapMicros: null, monthlyCapMicros: null, archivedAt: null };
const archived = { ...project, id: "p0", name: "A old project", archivedAt: new Date().toISOString() };

const browser = await launch();
const server = browser ? await startVite() : null;
const can = !!(browser && server);
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

const out = process.env.BOSSMAN_SCRATCH;
const saveShot = async (name: string, page: any) => {
  if (!out) return;
  mkdirSync(out, { recursive: true });
  await page.screenshot({ path: path.join(out, name), fullPage: true });
};

type OpenOpts = {
  projects?: unknown[];
  fail?: string;
  failProjects?: boolean;
  pendingProjects?: boolean;
  startBlock?: unknown;
  pendingStartBlock?: boolean;
  ceoName?: string;
  projectName?: string;
};

async function openSetup(width: number, height: number, opts: OpenOpts = {}) {
  const page: any = await browser!.newPage({ viewport: { width, height } });
  let added = false;
  const posts: unknown[] = [];
  const co = opts.ceoName ? { ...company, agents: company.agents.map((a) => ({ ...a, name: opts.ceoName! })) } : company;
  const prj = opts.projectName ? { ...project, name: opts.projectName } : project;
  const archivedPrj = { ...archived, name: opts.projectName ? `Old ${opts.projectName}` : archived.name };
  await page.route("**/api/**", (route: any) => {
    const url = new URL(route.request().url());
    const p = url.pathname;
    const method = route.request().method();
    let body: unknown;
    if (p === "/api/setup-progress") body = method === "PUT" ? {} : { dismissed: false, step: 7, companyId: "c1" };
    else if (p === "/api/companies") body = [co];
    else if (p === "/api/companies/c1/projects") {
      if (opts.pendingProjects) return;
      if (opts.failProjects) return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ message: "down" }) }).catch(() => undefined);
      body = opts.projects ?? [archivedPrj, prj];
    } else if (p === "/api/companies/c1/setup-checklist") body = [{ id: "ticket", label: "Write a first ticket", done: added }];
    else if (p === "/api/companies/c1/start-block") {
      if (opts.pendingStartBlock) return;
      body = opts.startBlock ?? { items: [], noFunding: [] };
    } else if (p === "/api/projects/p1/tickets" && method === "POST") {
      posts.push(JSON.parse(route.request().postData() ?? "{}"));
      if (opts.fail) return route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ message: opts.fail }) }).catch(() => undefined);
      added = true;
      body = { id: "t1" };
    } else body = API[p] ?? {};
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) }).catch(() => undefined);
  });
  await page.goto(`${server!.resolvedUrls.local[0]}#/setup`, { waitUntil: "domcontentloaded", timeout: 60_000 });
  if (opts.failProjects) await page.getByText("Boss Man couldn't load your projects. It tries again by itself in about a minute.").waitFor({ timeout: 30_000 });
  else if (opts.pendingProjects) await page.getByRole("button", { name: "Skip for now" }).waitFor({ timeout: 30_000 });
  else if (opts.projects?.length === 0 || (opts.projects?.length === 1 && opts.projects[0] === archived)) await page.getByRole("button", { name: "Go to that step" }).waitFor({ timeout: 30_000 });
  else await page.waitForSelector("#setup-ticket-title", { timeout: 30_000 });
  return { page, posts };
}

const primaries = (page: any) => page.locator("button.btn.primary").allInnerTexts();

// Geometry checks in the rendered step: no overlap between controls/buttons, each button's text on
// one line, every control and button inside the card's padding, and the tick box centred on its
// label's first line. The card's text is checked separately with contentEdgeProblems (BOS-3552).
const layoutProblems = () => {
  const errs: string[] = [];
  const card = document.querySelector<HTMLElement>(".setup-card");
  if (!card) return ["no .setup-card on the page"];
  const cs = getComputedStyle(card);
  const cb = card.getBoundingClientRect();
  const left = cb.left + parseFloat(cs.borderLeftWidth) + parseFloat(cs.paddingLeft);
  const right = cb.right - parseFloat(cs.borderRightWidth) - parseFloat(cs.paddingRight);
  const top = cb.top + parseFloat(cs.borderTopWidth) + parseFloat(cs.paddingTop);
  const bottom = cb.bottom - parseFloat(cs.borderBottomWidth) - parseFloat(cs.paddingBottom);
  if (card.scrollWidth - card.clientWidth > 1) errs.push(`card scrolls sideways by ${card.scrollWidth - card.clientWidth}px`);
  if (document.documentElement.scrollWidth > window.innerWidth) errs.push(`page scrolls sideways by ${document.documentElement.scrollWidth - window.innerWidth}px`);
  const boxes = [...card.querySelectorAll<HTMLElement>("button, input:not([type='checkbox']), textarea, select")].filter((el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  });
  for (const el of boxes) {
    const r = el.getBoundingClientRect();
    const name = `${el.tagName.toLowerCase()} "${(el.textContent || el.getAttribute("placeholder") || el.id || "").trim().slice(0, 28)}"`;
    if (r.left < left - 0.5 || r.right > right + 0.5 || r.top < top - 0.5 || r.bottom > bottom + 0.5) {
      errs.push(`${name} sits outside the card's padding (${r.left.toFixed(1)}..${r.right.toFixed(1)} of ${left.toFixed(1)}..${right.toFixed(1)})`);
    }
  }
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i]!.getBoundingClientRect();
      const b = boxes[j]!.getBoundingClientRect();
      const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      if (overlapX > 0.5 && overlapY > 0.5) errs.push(`controls overlap: "${boxes[i]!.textContent?.trim().slice(0, 20)}" and "${boxes[j]!.textContent?.trim().slice(0, 20)}"`);
    }
  }
  for (const btn of [...card.querySelectorAll<HTMLElement>("button")]) {
    const r = btn.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    const walker = document.createTreeWalker(btn, NodeFilter.SHOW_TEXT);
    const lines = new Set<number>();
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (!n.textContent?.trim()) continue;
      const range = document.createRange();
      range.selectNodeContents(n);
      for (const rect of [...range.getClientRects()]) if (rect.width > 0 && rect.height > 0) lines.add(Math.round(rect.top));
    }
    if (lines.size > 1) errs.push(`button "${btn.textContent?.trim()}" wraps onto ${lines.size} lines`);
  }
  const tick = [...card.querySelectorAll<HTMLElement>("label")].find((l) => l.querySelector("input[type='checkbox']"));
  if (tick) {
    const box = tick.querySelector<HTMLElement>("input[type='checkbox']")!.getBoundingClientRect();
    const walker = document.createTreeWalker(tick, NodeFilter.SHOW_TEXT);
    let first: DOMRect | null = null;
    for (let n = walker.nextNode(); n && !first; n = walker.nextNode()) {
      if (!n.textContent?.trim()) continue;
      const range = document.createRange();
      range.selectNodeContents(n);
      first = [...range.getClientRects()].find((r) => r.width > 0 && r.height > 0) ?? null;
    }
    if (first) {
      const boxMid = box.top + box.height / 2;
      const lineMid = first.top + first.height / 2;
      if (Math.abs(boxMid - lineMid) > 2) errs.push(`tick box centre ${boxMid.toFixed(1)} sits ${Math.abs(boxMid - lineMid).toFixed(1)}px off its label's first line centre ${lineMid.toFixed(1)}`);
    }
  }
  return errs;
};

async function expectLayout(page: any) {
  expect(await page.evaluate(layoutProblems)).toEqual([]);
  expect(await page.evaluate(contentEdgeProblems, { boxSelector: ".setup-card" })).toEqual([]);
}

describe.skipIf(!can)("setup first-task step states, in a browser (BOS-5073)", () => {
  for (const [name, width, height] of [["1440", 1440, 900], ["390", 390, 844]] as const) {
    it(`shows one main action and saves every state at ${name} px`, async () => {
      const { page, posts } = await openSetup(width, height);
      try {
        expect(await page.locator("h1").innerText()).toBe("First task");
        expect(css).toContain(".setup-nav");
        expect(
          await page.evaluate(() =>
            [...document.styleSheets].some((s) => {
              try {
                return [...s.cssRules].some((r) => r.cssText.includes(".setup-nav"));
              } catch {
                return false;
              }
            }),
          ),
        ).toBe(true);
        await page.getByText("Give it to Maeve now. They start within a minute or so, if they are free.", { exact: true }).waitFor({ timeout: 15_000 });
        const text = await page.locator("body").innerText();
        expect(text).toContain("This adds a task to the Board, in your project Client reports.");
        expect(text).toContain("Give it to Maeve now. They start within a minute or so, if they are free.");
        expect(text).toContain("If you leave this unticked, the task waits on the Board until you give it to someone.");
        expect(await primaries(page)).toEqual(["Skip for now"]);
        await expectLayout(page);
        await saveShot(`bos5073-empty-${name}.png`, page);

        await page.locator("#setup-ticket-title").fill("Draft a proposal");
        await page.locator("#setup-ticket-body").fill("A short proposal for a new client.");
        expect(await primaries(page)).toEqual(["Add this task"]);
        expect(await page.getByRole("button", { name: "Next without adding it" }).count()).toBe(1);
        await expectLayout(page);
        await saveShot(`bos5073-filled-unticked-${name}.png`, page);

        await page.locator("input[type='checkbox']").check();
        expect(await page.locator("body").innerText()).toContain("Maeve reads the task, plans it and gets it going.");
        expect(await primaries(page)).toEqual(["Add this task"]);
        await expectLayout(page);
        await saveShot(`bos5073-filled-ticked-${name}.png`, page);

        await page.getByRole("button", { name: "Next without adding it" }).click();
        expect(await page.locator("h1").innerText()).toBe("Before you go");
        await page.getByRole("button", { name: "Back", exact: true }).click();
        await page.waitForSelector("#setup-ticket-title", { timeout: 15_000 });
        expect(await page.locator("#setup-ticket-title").inputValue()).toBe("Draft a proposal");
        expect(await page.locator("#setup-ticket-body").inputValue()).toBe("A short proposal for a new client.");
        expect(await page.locator("input[type='checkbox']").isChecked()).toBe(true);
        expect(await page.locator("body").innerText()).toContain('You haven\'t added this task yet. Press "Add this task" to put it on the Board.');
        await expectLayout(page);
        await saveShot(`bos5073-restored-${name}.png`, page);

        await page.getByRole("button", { name: "Add this task" }).click();
        await page.getByRole("link", { name: "Open the task" }).waitFor({ timeout: 15_000 });
        expect(posts).toEqual([{ title: "Draft a proposal", body: "A short proposal for a new client.", assigneeAgentId: "a-ceo" }]);
        expect(await page.locator("body").innerText()).toContain("Added to Client reports and given to Maeve.");
        expect(await page.locator("body").innerText()).toContain("If you leave this unticked, the task waits on the Board until you give it to someone.");
        expect(await primaries(page)).toEqual(["Next: Before you go"]);
        await expectLayout(page);
        await saveShot(`bos5073-added-ticked-${name}.png`, page);

        await page.locator("#setup-ticket-title").fill("Another task");
        expect(await page.locator("body").innerText()).not.toContain("Added to Client reports and given to Maeve.");
        expect(await primaries(page)).toEqual(["Add this task"]);
        await expectLayout(page);
        await saveShot(`bos5073-added-then-typed-${name}.png`, page);

        const scroll = await page.evaluate(() => ({ scrollW: document.documentElement.scrollWidth, innerW: window.innerWidth }));
        expect(scroll.scrollW).toBeLessThanOrEqual(scroll.innerW);
      } finally {
        await page.close();
      }

      const descOnly = await openSetup(width, height);
      try {
        await descOnly.page.locator("#setup-ticket-body").fill("Only a description");
        expect(await descOnly.page.locator("body").innerText()).toContain("Give the task a title first.");
        expect(await descOnly.page.getByRole("button", { name: "Add this task" }).isDisabled()).toBe(true);
        expect(await primaries(descOnly.page)).toEqual(["Add this task"]);
        await expectLayout(descOnly.page);
        await saveShot(`bos5073-description-only-${name}.png`, descOnly.page);
        await descOnly.page.getByRole("button", { name: "Next without adding it" }).click();
        expect(await descOnly.page.locator("h1").innerText()).toBe("Before you go");
        await descOnly.page.getByRole("button", { name: "Back", exact: true }).click();
        await descOnly.page.waitForSelector("#setup-ticket-body", { timeout: 15_000 });
        expect(await descOnly.page.locator("#setup-ticket-body").inputValue()).toBe("Only a description");
        const restoredText = await descOnly.page.locator("body").innerText();
        expect(restoredText).toContain("You haven't added this task yet.");
        expect(restoredText).not.toContain('Press "Add this task"');
        await expectLayout(descOnly.page);
        await saveShot(`bos5073-restored-description-only-${name}.png`, descOnly.page);
      } finally {
        await descOnly.page.close();
      }

      const unticked = await openSetup(width, height);
      try {
        await unticked.page.locator("#setup-ticket-title").fill("No owner yet");
        await unticked.page.getByRole("button", { name: "Add this task" }).click();
        await unticked.page.getByRole("link", { name: "Open the task" }).waitFor({ timeout: 15_000 });
        expect(await unticked.page.locator("body").innerText()).toContain("Added to Client reports. Nobody has it yet: open it and choose who should do it.");
        await expectLayout(unticked.page);
        await saveShot(`bos5073-added-unticked-${name}.png`, unticked.page);
      } finally {
        await unticked.page.close();
      }

      const failed = await openSetup(width, height, { fail: "That project is archived." });
      try {
        await failed.page.locator("#setup-ticket-title").fill("Try this");
        await failed.page.locator("#setup-ticket-body").fill("Still here");
        await failed.page.getByRole("button", { name: "Next without adding it" }).click();
        expect(await failed.page.locator("h1").innerText()).toBe("Before you go");
        await failed.page.getByRole("button", { name: "Back", exact: true }).click();
        await failed.page.waitForSelector("#setup-ticket-title", { timeout: 15_000 });
        expect(await failed.page.locator("body").innerText()).toContain("You haven't added this task yet.");
        await failed.page.getByRole("button", { name: "Add this task" }).click();
        await failed.page.getByRole("alert").waitFor({ timeout: 15_000 });
        expect(await failed.page.getByRole("alert").innerText()).toBe("The task wasn't added: That project is archived. What you typed is still here. Try again.");
        const failedText = await failed.page.locator("body").innerText();
        expect(failedText).not.toContain("You haven't added this task yet.");
        expect(await failed.page.locator("#setup-ticket-title").inputValue()).toBe("Try this");
        expect(await primaries(failed.page)).toEqual(["Add this task"]);
        await expectLayout(failed.page);
        await saveShot(`bos5073-failed-${name}.png`, failed.page);
      } finally {
        await failed.page.close();
      }

      const none = await openSetup(width, height, { projects: [archived] });
      try {
        expect(await none.page.locator("body").innerText()).toContain('A task needs a project to go in. Name one in the "What will your team work on?" step, then come back.');
        expect(await primaries(none.page)).toEqual(["Go to that step"]);
        await expectLayout(none.page);
        await saveShot(`bos5073-no-project-${name}.png`, none.page);
      } finally {
        await none.page.close();
      }

      const loadFailed = await openSetup(width, height, { failProjects: true });
      try {
        const text = await loadFailed.page.locator("body").innerText();
        expect(text).toContain("Boss Man couldn't load your projects. It tries again by itself in about a minute.");
        expect(text).not.toContain("A task needs a project");
        expect(await primaries(loadFailed.page)).toEqual(["Skip for now"]);
        expect(await loadFailed.page.getByRole("button", { name: "Back", exact: true }).count()).toBe(1);
        await expectLayout(loadFailed.page);
        await saveShot(`bos5073-projects-failed-${name}.png`, loadFailed.page);
      } finally {
        await loadFailed.page.close();
      }

      const loading = await openSetup(width, height, { pendingProjects: true });
      try {
        const text = await loading.page.locator("body").innerText();
        expect(text).not.toContain("A task needs a project");
        expect(text).not.toContain("couldn't load your projects");
        expect(await primaries(loading.page)).toEqual(["Skip for now"]);
        expect(await loading.page.getByRole("button", { name: "Back", exact: true }).count()).toBe(1);
        await expectLayout(loading.page);
        await saveShot(`bos5073-projects-loading-${name}.png`, loading.page);
      } finally {
        await loading.page.close();
      }
    }, 120_000);
  }

  it("wraps a long project name and a long CEO name at 390 px without running off the card", async () => {
    const longProject = "Client" + "x".repeat(54);
    const longCeo = "Maeve the chief executive for our northern regional partnership";
    const { page } = await openSetup(390, 844, { projectName: longProject, ceoName: longCeo });
    try {
      expect(await page.locator("body").innerText()).toContain(longProject);
      await expectLayout(page);
      await page.locator("#setup-ticket-title").fill("A first task with a title that is comfortably long but still wraps cleanly");
      await page.locator("input[type='checkbox']").check();
      expect(await page.locator("body").innerText()).toContain(longCeo);
      await expectLayout(page);
      await page.getByRole("button", { name: "Add this task" }).click();
      await page.getByRole("link", { name: "Open the task" }).waitFor({ timeout: 15_000 });
      expect(await page.locator("body").innerText()).toContain(`Added to ${longProject} and given to ${longCeo}.`);
      await expectLayout(page);
      await saveShot("bos5073-long-names-390.png", page);
    } finally {
      await page.close();
    }
  }, 90_000);

  it("fits every tick label and both added lines at 390 px", async () => {
    const variants: Array<{ name: string; startBlock?: unknown; pending?: boolean; text: string; full: string }> = [
      { name: "not-yet-known", pending: true, text: "Give it to Maeve.", full: "Give it to Maeve." },
      { name: "ready", text: "Give it to Maeve now. They start within a minute or so, if they are free.", full: "Give it to Maeve now. They start within a minute or so, if they are free." },
      { name: "account-and-runner", startBlock: { items: [{ id: "claude", label: "an account" }, { id: "runner", label: "a runner" }], noFunding: [] }, text: "Give it to Maeve. They start once an account and the runner are connected.", full: "Give it to Maeve. They start once an account and the runner are connected." },
      { name: "account", startBlock: { items: [{ id: "funding", label: "what pays" }], noFunding: [] }, text: "Give it to Maeve. They start once an account is connected.", full: "Give it to Maeve. They start once an account is connected." },
      { name: "runner", startBlock: { items: [{ id: "runner", label: "a runner" }], noFunding: [] }, text: "Give it to Maeve. They start once the runner is connected.", full: "Give it to Maeve. They start once the runner is connected." },
    ];
    for (const v of variants) {
      const { page } = await openSetup(390, 844, { startBlock: v.startBlock, pendingStartBlock: v.pending });
      try {
        await page.getByText(v.text, { exact: true }).waitFor({ timeout: 15_000 });
        expect(await page.locator("body").innerText()).toContain(v.text);
        await expectLayout(page);
        await page.locator("input[type='checkbox']").check();
        expect(await page.locator("body").innerText()).toContain("Maeve reads the task, plans it and gets it going.");
        await expectLayout(page);
        await page.locator("input[type='checkbox']").uncheck();
        expect(await page.locator("body").innerText()).toContain("If you leave this unticked, the task waits on the Board until you give it to someone.");
        await expectLayout(page);
      } finally {
        await page.close();
      }
    }
    for (const ticked of [false, true]) {
      const { page } = await openSetup(390, 844);
      try {
        await page.locator("#setup-ticket-title").fill("A first task");
        if (ticked) await page.locator("input[type='checkbox']").check();
        await page.getByRole("button", { name: "Add this task" }).click();
        await page.getByRole("link", { name: "Open the task" }).waitFor({ timeout: 15_000 });
        expect(await page.locator("body").innerText()).toContain(ticked ? "Added to Client reports and given to Maeve." : "Added to Client reports. Nobody has it yet: open it and choose who should do it.");
        await expectLayout(page);
      } finally {
        await page.close();
      }
    }
  }, 120_000);
});
