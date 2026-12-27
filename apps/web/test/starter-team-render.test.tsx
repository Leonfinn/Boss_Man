import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { StarterRolesPanel } from "../src/pages/Setup";
import type { StarterRole } from "@boss-man/shared";

// A rendering check of the setup guide's starter-team card (BOS-3258, BOS-2511). The card lists the roles a new company
// is hired with on one press. This renders the real panel to markup with the real styles.css and reads it in a headless
// browser at the owner's two devices (Safari 1550 wide, the Brave foldable 1667×724) and a phone width, with the Code
// card (six roles) and one long role name, so a long name or a small screen can't push the button or a line off the card.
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
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `starter-team-${name}.png`) : null);

const codeRoles: StarterRole[] = [
  { id: "scrum-master", name: "Scrum Master", why: "Posts short updates and spots work that is stuck." },
  { id: "product-manager", name: "Product Manager", why: "Turns ideas into well-formed tickets in priority order." },
  { id: "wiki-maintainer", name: "Wiki Maintainer", why: "Keeps the wiki tidy and files what finished work produced." },
  { id: "senior-developer", name: "Senior Developer", why: "Reviews risky or complex work and builds the hardest pieces. Also reads medium-risk work so it no longer waits for the CEO.", secondReader: true },
  { id: "security-reviewer", name: "Security Reviewer", why: "Reviews changes for security before they ship." },
  // A long role name to prove it wraps rather than pushing the button off the card.
  { id: "senior-infra" as StarterRole["id"], name: "Senior Infrastructure Engineer and Backup Keeper", why: "Owns the machines, services, backups and deploys you run." },
];

const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main" style="padding:16px">${renderToStaticMarkup(<StarterRolesPanel roles={codeRoles} unticked={new Set()} onToggle={() => {}} busy={false} onHire={() => {}} note={null} />)}</main></body></html>`;

const read = () => {
  const card = document.querySelector(".starter-team-card") as HTMLElement | null;
  const btn = card?.querySelector("button") as HTMLElement | null;
  const box = card?.getBoundingClientRect();
  const b = btn?.getBoundingClientRect();
  const roles = [...document.querySelectorAll(".starter-team-card li[data-role]")].map((li) => {
    const el = li as HTMLElement;
    const r = el.getBoundingClientRect();
    return {
      name: el.querySelector("strong")?.textContent ?? "",
      // The role sits inside the card and doesn't scroll sideways.
      inside: !box || (r.left >= box.left - 0.5 && r.right <= box.right + 0.5),
      overflow: el.scrollWidth - el.clientWidth,
      // The checkbox keeps its size and doesn't overlap the text.
      checkboxRight: (el.querySelector("input") as HTMLElement).getBoundingClientRect().right,
      textLeft: (el.querySelector("span") as HTMLElement).getBoundingClientRect().left,
    };
  });
  return {
    cardVisible: !!card && !!box && box.width > 0 && box.height > 0,
    roles,
    // The hire button is inside the card and does not run off it.
    buttonInside: !!btn && !!b && !!box && b.left >= box.left - 0.5 && b.right <= box.right + 0.5,
    cardOverflow: card ? card.scrollWidth - card.clientWidth : 0,
  };
};

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("starter team card in a real browser (BOS-3258)", () => {
  for (const d of devices) {
    it(`${d.name}: every role and the hire button stay inside the card, and a long name wraps`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(html, { waitUntil: "load" });
        const got = await page.evaluate(read);
        expect(got.cardVisible).toBe(true);
        expect(got.roles).toHaveLength(codeRoles.length);
        expect(got.buttonInside).toBe(true);
        expect(got.cardOverflow).toBeLessThanOrEqual(1);
        for (const r of got.roles) {
          expect(r.inside, r.name).toBe(true);
          expect(r.overflow, r.name).toBeLessThanOrEqual(1);
          // The checkbox is to the left of its text, never on top of it.
          expect(r.checkboxRight, r.name).toBeLessThanOrEqual(r.textLeft + 0.5);
        }
        const path = await shotPath(d.name);
        if (path) await page.screenshot({ path, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
