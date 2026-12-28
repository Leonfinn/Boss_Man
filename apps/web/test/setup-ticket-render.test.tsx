import { mkdirSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { API, launch, startVite } from "./real-page";

// BOS-5073: the first-task wizard step at 1440 and 390 px in its three states (empty, filled in,
// added). The real app and styles.css load through Vite; the API answers with fixtures. Skipped,
// not failed, where no browser or Vite is installed.

const ceo = { id: "a-ceo", companyId: "c1", name: "Maeve", role: "ceo", agentKind: "claude", model: null, fundingSourceId: null, paused: false, starred: false, duty: null };
const company = { id: "c1", name: "Harbour Studio", mission: null, paused: false, ticketPrefix: "HAR", agents: [ceo] };
const project = { id: "p1", companyId: "c1", name: "Client reports", repoUrl: null, defaultBranch: "main", verifyCommand: null, deepVerifyCommand: null, landing: "merge", gitHost: null, gitApiBase: null, starred: false, ticketCostCapMicros: null, monthlyCapMicros: null, archivedAt: null };
const archived = { ...project, id: "p0", name: "A old project", archivedAt: "2026-01-01T00:00:00.000Z" };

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

async function openSetup(width: number, height: number) {
  const page: any = await browser!.newPage({ viewport: { width, height } });
  let added = false;
  const posts: unknown[] = [];
  await page.route("**/api/**", (route: any) => {
    const url = new URL(route.request().url());
    const p = url.pathname;
    const method = route.request().method();
    let body: unknown;
    if (p === "/api/setup-progress") body = method === "PUT" ? {} : { dismissed: false, step: 7, companyId: "c1" };
    else if (p === "/api/companies") body = [company];
    else if (p === "/api/companies/c1/projects") body = [archived, project];
    else if (p === "/api/companies/c1/setup-checklist") body = [{ id: "ticket", label: "Write a first ticket", done: added }];
    else if (p === "/api/companies/c1/start-block") body = { items: [], noFunding: [] };
    else if (p === "/api/projects/p1/tickets" && method === "POST") {
      posts.push(JSON.parse(route.request().postData() ?? "{}"));
      added = true;
      body = { id: "t1" };
    } else body = API[p] ?? {};
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) }).catch(() => undefined);
  });
  await page.goto(`${server!.resolvedUrls.local[0]}#/setup`, { waitUntil: "domcontentloaded", timeout: 60_000 });
  await page.waitForSelector("#setup-ticket-title", { timeout: 30_000 });
  return { page, posts };
}

const primaries = (page: any) => page.locator("button.btn.primary").allInnerTexts();

describe.skipIf(!can)("setup first-task step states, in a browser (BOS-5073)", () => {
  for (const [name, width, height] of [["1440", 1440, 900], ["390", 390, 844]] as const) {
    it(`shows one main action and saves the three states at ${name} px`, async () => {
      const { page, posts } = await openSetup(width, height);
      try {
        expect(await page.locator("h1").innerText()).toBe("First task");
        expect(await page.locator("body").innerText()).toContain("Client reports");
        expect(await page.locator("body").innerText()).toContain("Maeve");
        expect(await primaries(page)).toEqual(["Skip for now"]);
        await saveShot(`bos5073-empty-${name}.png`, page);

        await page.locator("#setup-ticket-title").fill("Draft a proposal");
        await page.locator("#setup-ticket-body").fill("A short proposal for a new client.");
        await page.locator("input[type='checkbox']").check();
        expect(await primaries(page)).toEqual(["Add this task"]);
        await saveShot(`bos5073-filled-${name}.png`, page);

        await page.getByRole("button", { name: "Add this task" }).click();
        await page.getByRole("link", { name: "Open the task" }).waitFor({ timeout: 15_000 });
        expect(posts).toEqual([{ title: "Draft a proposal", body: "A short proposal for a new client.", assigneeAgentId: "a-ceo" }]);
        expect(await primaries(page)).toEqual(["Next: Before you go"]);
        await saveShot(`bos5073-added-${name}.png`, page);

        const scroll = await page.evaluate(() => ({ scrollW: document.documentElement.scrollWidth, innerW: window.innerWidth }));
        expect(scroll.scrollW).toBeLessThanOrEqual(scroll.innerW);
      } finally {
        await page.close();
      }
    }, 60_000);
  }
});
