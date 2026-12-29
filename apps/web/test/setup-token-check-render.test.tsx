import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { API, launch, startVite, stubApi, type Page } from "./real-page";

// BOS-5087: the real setup wizard with the real styles.css in headless Chromium at laptop and phone widths:
// the Claude plan token and git token result lines, the Test again button, and nothing running off the card.
// Saves screenshots to BOSSMAN_SCRATCH when it is set; the ticket's marked before/after shots come from
// scripts/screenshot.mjs --api.

const browser = await launch();
const server = await startVite();
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

const skip = !browser || !server;
const scratch = process.env.BOSSMAN_SCRATCH;
const cssPresent = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8").length > 0;

const ceo = { id: "a1", name: "CEO", role: "ceo", agentKind: "claude", status: "idle", companyId: "c1", model: null, fundingSourceId: "f1", paused: false, starred: false, duty: null };
const company = { id: "c1", name: "App Co", mission: "Ship the shop", paused: false, ticketPrefix: "APP", agents: [ceo] };
const project = { id: "p1", companyId: "c1", name: "Site", repoUrl: "https://github.com/example/site.git", defaultBranch: "main", verifyCommand: "pnpm test", deepVerifyCommand: null, landing: "merge", gitHost: "github", gitApiBase: "https://api.github.com", starred: false, ticketCostCapMicros: null, monthlyCapMicros: null, archivedAt: null };
const checklist = (over: Record<string, object>) =>
  [
    { id: "company", label: "Say what the company is for", done: true },
    { id: "project", label: "Add a project with its repo", done: true },
    { id: "runner", label: "Start the runner", done: true },
    { id: "credential", label: "Connect an account to run on", done: true },
    { id: "git", label: "Add a git token", done: true },
    { id: "checks", label: "Choose the check before merging", done: true },
    { id: "funding", label: "Choose what pays for the CEO", done: true },
    { id: "ticket", label: "Write a first ticket", done: false },
    { id: "merged", label: "First ticket merged", done: false },
  ].map((i) => ({ ...i, ...(over[i.id] ?? {}) }));

const claudeApi = (over: Record<string, object>) => ({
  ...API,
  "/api/companies": [company],
  "/api/setup-progress": { dismissed: false, step: 3, companyId: "c1", work: "code" },
  "/api/companies/c1/projects": [project],
  "/api/companies/c1/grants": [{ id: "g1", envName: "CLAUDE_CODE_OAUTH_TOKEN", secretId: "s1", secretName: "App Co Claude plan", hint: null, deployTargetId: null, agentIds: [] }],
  "/api/secrets": [{ id: "s1", name: "App Co Claude plan", kind: "claude_oauth_token", hint: null, expiresAt: null }],
  "/api/funding-sources": [{ id: "f1", name: "App Co Claude", kind: "subscription", provider: "anthropic", secretId: "s1" }],
  "/api/companies/c1/setup-checklist": checklist(over),
});

const gitApi = (git: Record<string, unknown>) => ({
  ...API,
  "/api/companies": [{ ...company, agents: [{ ...ceo, fundingSourceId: null }] }],
  "/api/setup-progress": { dismissed: false, step: 4, companyId: "c1", work: "code" },
  "/api/companies/c1/projects": [project],
  "/api/companies/c1/grants": [{ id: "g1", envName: "GIT_TOKEN", secretId: "s2", secretName: "App Co git token", hint: null, deployTargetId: null, agentIds: [] }],
  "/api/secrets": [{ id: "s2", name: "App Co git token", kind: "generic", hint: null, expiresAt: null }],
  "/api/funding-sources": [],
  "/api/companies/c1/setup-checklist": checklist({ git }),
});

async function openStep(api: Record<string, unknown>, step: 3 | 4, width: number): Promise<Page> {
  const page = (await browser!.newPage({ viewport: { width, height: width < 700 ? 844 : 900 }, deviceScaleFactor: 1, hasTouch: width < 700, isMobile: width < 700 })) as Page;
  await stubApi(page, api);
  await page.goto(`${server!.resolvedUrls.local[0]}#/setup`, { waitUntil: "domcontentloaded", timeout: 60_000 });
  if (step === 3) {
    await page.waitForSelector('[data-testid="setup-connect-row-claude-plan"] .connect-pick', { timeout: 30_000 });
    await page.click('[data-testid="setup-connect-row-claude-plan"] .connect-pick');
    await page.waitForSelector(".connect-detail", { timeout: 10_000 });
  } else {
    await page.waitForSelector(".setup-card p[role='status']", { timeout: 30_000 });
  }
  await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => undefined);
  return page;
}

const shot = async (page: Page, name: string) => {
  if (!scratch) return;
  const dir = path.join(scratch, "bos-5087");
  mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: path.join(dir, `render-${name}.png`), fullPage: true });
};

type Metrics = { text: string; scrollW: number; innerW: number; inside: boolean; overlap: boolean };

async function measure(page: Page, needle: string, button?: string): Promise<Metrics> {
  return page.evaluate(
    ({ needle, button }: { needle: string; button?: string }) => {
      const card = document.querySelector<HTMLElement>(".setup-card")!;
      const text = card.innerText;
      const statuses = Array.from(card.querySelectorAll<HTMLElement>("p[role='status'], span[role='status']"));
      const result = statuses.find((s) => s.textContent?.includes(needle))!;
      const r = result.getBoundingClientRect();
      const c = card.getBoundingClientRect();
      const b = button ? Array.from(card.querySelectorAll<HTMLButtonElement>("button")).find((x) => x.textContent?.trim() === button)?.getBoundingClientRect() : undefined;
      const overlap = !!b && !(r.right <= b.left || b.right <= r.left || r.bottom <= b.top || b.bottom <= r.top);
      const inside = r.left >= c.left - 1 && r.right <= c.right + 1 && (!b || (b.left >= c.left - 1 && b.right <= c.right + 1 && b.width > 0 && b.height > 0));
      return { text, scrollW: document.documentElement.scrollWidth, innerW: window.innerWidth, inside, overlap };
    },
    { needle, button },
  );
}

describe.skipIf(skip)("setup token test results on the real wizard (BOS-5087)", () => {
  for (const width of [1440, 390]) {
    it(`${width}px: Claude refused says so, with the steps to replace it, inside the card`, async () => {
      expect(cssPresent).toBe(true);
      const page = await openStep(claudeApi({ credential: { done: false, label: "Replace your Claude setup token", test: { status: "refused", reason: "refused", message: "Claude didn't accept this token. It may have expired, or part of it may be missing." } } }), 3, width);
      try {
        await shot(page, `claude-refused-${width}`);
        const m = await measure(page, "Claude didn't accept this token");
        expect(m.text).toContain("Not working");
        expect(m.text).toContain("Claude Pro or Max plan");
        expect(m.text).not.toContain("Test again");
        expect(m.inside).toBe(true);
        expect(m.scrollW).toBeLessThanOrEqual(m.innerW + 1);
      } finally {
        await page.close();
      }
    });

    it(`${width}px: Claude not tested shows the wizard reason, carry on text and Test again inside the card`, async () => {
      expect(cssPresent).toBe(true);
      const page = await openStep(
        claudeApi({ runner: { done: false }, credential: { done: false, label: "Test your Claude setup token", test: { status: "not_tested", reason: "runner_offline", message: "The test runs in your agents' workspace, which isn't connected. Once it is connected, test it again." } } }),
        3,
        width,
      );
      try {
        await shot(page, `claude-not-tested-${width}`);
        const m = await measure(page, "Your token is saved, but it hasn't been tested yet", "Test again");
        expect(m.text).toContain("Not tested yet");
        expect(m.text).toContain("That is the next step");
        expect(m.text).toContain("You can press Skip this step and come back to this later.");
        expect(m.inside).toBe(true);
        expect(m.overlap).toBe(false);
        expect(m.scrollW).toBeLessThanOrEqual(m.innerW + 1);
      } finally {
        await page.close();
      }
    });

    it(`${width}px: git token refused says why and offers Test again inside the card`, async () => {
      expect(cssPresent).toBe(true);
      const page = await openStep(
        gitApi({
          done: false,
          label: "Fix your git token",
          tests: {
            p1: {
              status: "refused",
              reason: "unauthorized",
              host: "github",
              repo: "example/site",
              message: "GitHub didn't accept this token. It may have expired, or part of it may be missing. Make a new one with the steps under \"How do I get a token?\" above.",
            },
          },
        }),
        4,
        width,
      );
      try {
        await shot(page, `git-refused-${width}`);
        const m = await measure(page, "GitHub didn't accept this token", "Test again");
        expect(m.text).toContain("How do I get a token?");
        expect(m.text).not.toContain("replace the old one in Settings → Secrets");
        expect(m.inside).toBe(true);
        expect(m.overlap).toBe(false);
        expect(m.scrollW).toBeLessThanOrEqual(m.innerW + 1);
      } finally {
        await page.close();
      }
    });

    it(`${width}px: git token that can read but not save says so and offers Test again inside the card`, async () => {
      expect(cssPresent).toBe(true);
      const page = await openStep(
        gitApi({
          done: false,
          label: "Fix your git token",
          tests: {
            p1: {
              status: "read_only",
              reason: "read_only",
              host: "github",
              repo: "example/site",
              message: "This token can read example/site but not save to it, so agents couldn't deliver work. Open the token on GitHub and set Contents, Pull requests and Workflows to Read and write, then test it again.",
            },
          },
        }),
        4,
        width,
      );
      try {
        await shot(page, `git-read-only-${width}`);
        const m = await measure(page, "This token can read example/site but not save to it", "Test again");
        expect(m.text).not.toContain("The token works");
        expect(m.inside).toBe(true);
        expect(m.overlap).toBe(false);
        expect(m.scrollW).toBeLessThanOrEqual(m.innerW + 1);
      } finally {
        await page.close();
      }
    });

    it(`${width}px: git not tested yet shows the reason, technical detail and Test again inside the card`, async () => {
      expect(cssPresent).toBe(true);
      const page = await openStep(
        gitApi({
          done: false,
          label: "Test your git token",
          tests: {
            p1: {
              status: "not_tested",
              reason: "unreachable",
              host: "github",
              repo: "example/site",
              detail: "getaddrinfo ENOTFOUND",
              message: "Not tested yet. Boss Man couldn't reach GitHub. Check the repo address and your internet connection, then test it again.",
            },
          },
        }),
        4,
        width,
      );
      try {
        await shot(page, `git-not-tested-${width}`);
        const m = await measure(page, "Not tested yet. Boss Man couldn't reach GitHub", "Test again");
        expect(m.text).toContain("Technical detail: getaddrinfo ENOTFOUND");
        expect(m.inside).toBe(true);
        expect(m.overlap).toBe(false);
        expect(m.scrollW).toBeLessThanOrEqual(m.innerW + 1);
      } finally {
        await page.close();
      }
    });
  }
});
