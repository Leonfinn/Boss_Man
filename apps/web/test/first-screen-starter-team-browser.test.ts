// @vitest-environment node
// BOS-4646: pressing Hire on the new-company first screen keeps the owner on that screen and says who was hired,
// instead of dropping them on "No projects yet". This mounts the real app (Vite in-process) in a real browser with a
// stateful API stub, so the company really becomes hired on reload. With BOSSMAN_SCRATCH set the state after Hire is
// saved at the ticket's three widths. Skipped, not failed, where no browser or Vite is installed.
import { mkdirSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { starterRolesFor } from "@boss-man/shared";
import { API, launch, startVite } from "./real-page";

const browser = await launch();
const server = browser ? await startVite() : null;
const can = !!(browser && server);
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

const out = process.env.BOSSMAN_SCRATCH;
const SIZES = [
  { name: "brave-1667", width: 1667, height: 724, ratio: 3, touch: true },
  { name: "safari-1550", width: 1550, height: 1611, ratio: 2, touch: false },
  { name: "phone-390", width: 390, height: 844, ratio: 2, touch: true },
] as const;

const roles = starterRolesFor("code");
const ceo = { id: "ceo-1", companyId: "c1", name: "CEO", role: "ceo", agentKind: "claude", model: "claude-opus-4-5", fundingSourceId: "f1", paused: false, starred: false, duty: null };
const company = { id: "c1", name: "Code Co", mission: null, paused: false, purpose: "code", agents: [ceo] };
const hiredCompany = {
  ...company,
  agents: [
    ceo,
    ...roles.map((r, i) => ({
      id: `a${i}`,
      companyId: "c1",
      name: r.name,
      role: "worker",
      agentKind: "claude",
      model: "claude-opus-4-5",
      fundingSourceId: "f1",
      paused: false,
      starred: false,
      duty: r.duty ?? null,
      template: r.template ?? null,
    })),
  ],
};

describe.skipIf(!can)("new-company first screen after Hire (BOS-4646)", () => {
  for (const s of SIZES) {
    it(`${s.name}: pressing Hire shows who was hired and not 'No projects yet'`, async () => {
      const page = await browser!.newPage({ viewport: { width: s.width, height: s.height }, deviceScaleFactor: s.ratio, hasTouch: s.touch, isMobile: s.touch });
      try {
        let hired = false;
        await page.route("**/api/**", (route: any) => {
          const req = route.request();
          const p = new URL(req.url()).pathname;
          let body: unknown;
          if (p === "/api/companies") body = [hired ? hiredCompany : company];
          else if (p === "/api/companies/c1/starter-team") {
            if (req.method() === "POST") {
              hired = true;
              body = { hired: roles.map((r) => r.name), skipped: [] };
            } else body = { purpose: "code", roles, hired };
          } else if (p === "/api/companies/c1/projects") body = [];
          else if (p === "/api/funding-sources" || p === "/api/companies/c1/funding-sources") body = [{ id: "f1", name: "Claude Max", kind: "subscription", provider: "anthropic" }];
          else if (p in API) body = API[p];
          else body = {};
          return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) }).catch((e: unknown) => {
            if (!/has been closed|closed/i.test(String((e as Error)?.message ?? e))) throw e;
          });
        });
        await page.goto(`${server!.resolvedUrls.local[0]}#board`, { waitUntil: "domcontentloaded", timeout: 60_000 });
        await page.getByRole("heading", { name: "Approve your starter team" }).waitFor({ state: "visible", timeout: 30_000 });
        await page.getByRole("button", { name: "Hire the starter team" }).click();
        await page.waitForFunction(
          () => !!document.querySelector(".starter-team-card [role='status']") || (document.body.innerText ?? "").includes("No projects yet"),
          undefined,
          { timeout: 15_000 },
        );
        if (out) {
          mkdirSync(out, { recursive: true });
          await page.screenshot({ path: path.join(out, `bos-4646-first-screen-hire-${s.name}.png`), fullPage: false });
        }
        const text = await page.locator("main").innerText();
        expect(text).not.toContain("No projects yet");
        expect(text).toContain("Hired ");
        expect(await page.getByRole("button", { name: "Continue to create your first project" }).isVisible()).toBe(true);
      } finally {
        await page.close();
      }
    }, 60_000);
  }
});
