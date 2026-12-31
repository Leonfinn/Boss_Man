// BOS-4557 (R19d): a step naming a button, link or field on an outside site, or citing a screenshot, must quote the
// exact words seen on the page or image with that date. If nobody on our side can open the page (needs a sign-in or
// the browser fails), the card's first line says so, step 1 asks for a screenshot of the first screen, and steps for
// later screens are refused until then. Applies to raise_decision, reissue, escalate and ownerSetup; Boss Man's own
// screens are judged as before.
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { OWNER_FIELDS, OWNER_SECTIONS } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { agents, decisions, tickets } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";
import { checkAsk } from "../src/services/card-check.js";
import { checkOwnerSetup, ownerSetupWriteCheck } from "../src/services/owner-setup-check.js";
import { lintOwnerSteps, NOT_OVERRIDABLE, SCREEN_DIFFERENT_OPTION } from "../src/services/steps.js";
import { signedInOwner } from "./helpers/owner-session.js";

const NOW = new Date("2026-12-22T12:00:00Z");
const SERVER = "boss.example.net";
const DOC = "https://docs.example.org/support/appeal";
const IMG = "11223344-5566-4777-8888-9900aabbccdd";
const r19d = (steps: string[], extra: Parameters<typeof lintOwnerSteps>[1] = {}) =>
  lintOwnerSteps(steps, { serverHost: SERVER, now: NOW, ...(extra as object) }).refuse.filter((f) => f.rule === "R19d");

describe("R19d criterion 1: outside-site button, link or field needs quoted words and date", () => {
  it.each([
    ["button on outside URL", "Open https://dash.cloudflare.com/profile/api-tokens and press Create Token."],
    ["link on outside URL", "Open https://github.com/login and click the contact support link."],
    ["field on outside URL", "Open https://support.example.com/appeal and fill in the Email field."],
    ["box on vendor named in words", "In GitHub, paste the appeal text into the Bio box."],
    ["arrow path on outside site", "On GitHub, open Settings → Developer settings → Personal access tokens."],
    ["quoted button with no date", 'Open https://dash.cloudflare.com/profile/api-tokens and click "Create Token".'],
    ["date present but no quoted words", "Open https://dash.cloudflare.com/profile/api-tokens (opened 2026-12-22) and press Create Token."],
    ["not-seen date alone does not satisfy the quote+date check", `Open https://dash.cloudflare.com/profile/api-tokens (not seen: ${DOC}, 2026-12-22) and click "Create Token".`],
    ["stop option text does not satisfy the quote check", `Open https://dash.cloudflare.com/profile/api-tokens (2026-12-22) and click Create Token. Answer "${SCREEN_DIFFERENT_OPTION}" if it differs.`],
    ["future date is refused", 'Open https://dash.cloudflare.com/profile/api-tokens (opened 2027-06-01): click "Create Token".'],
    ["invalid calendar date is refused", 'Open https://dash.cloudflare.com/profile/api-tokens (opened 2026-02-31): click "Create Token".'],
    // Round 1 (Rex): a capital at the start of the sentence.
    ["sentence-initial capital verb", "Open https://dash.cloudflare.com/profile/api-tokens. Press Generate."],
    // Round 1 (Jane): lower-case control names.
    ["lower-case press submit", "Open https://support.example.com/appeal and press submit."],
    ["lower-case click continue", "On GitHub, click continue."],
  ])("refuses %s and says plainly what to add", (_name, step) => {
    const found = r19d([step]);
    expect(found).toHaveLength(1);
    expect(found[0]!.step).toBe(1);
    expect(found[0]!.problem).toContain("exact words");
    expect(found[0]!.problem).toContain("date");
  });

  it("passes when the step quotes words from the opened page with a real date", () => {
    expect(r19d(['Open https://dash.cloudflare.com/profile/api-tokens (opened 2026-12-22, shows "Create Token") and click "Create Token".'])).toEqual([]);
    expect(r19d(['On GitHub (opened 22 Dec 2026): page shows "Unable to sign in". Click the "Unable to sign in" link.'])).toEqual([]);
    expect(r19d(['Open https://support.example.com/appeal (opened 2026-12-22): form shows "Email address". Fill in the "Email address" field.'])).toEqual([]);
  });

  it("leaves Boss Man's own screens and own-host links untouched", () => {
    expect(r19d(["Open Settings → Secrets and press Save."])).toEqual([]);
    expect(r19d(["On the Board, click Move and fill in the Title field."])).toEqual([]);
    expect(r19d([`Open https://${SERVER}/settings and click the Save button.`])).toEqual([]);
    expect(r19d(["Open http://localhost:3100/settings and press Rotate."])).toEqual([]);
    // Existing Boss Man screen checks (R7/R8) still judge Boss Man steps as before.
    expect(lintOwnerSteps(["Open Settings → Secrets and press Fake Button."], { serverHost: SERVER, now: NOW }).refuse.map((f) => f.rule)).toEqual(["R7"]);
    // A card saying the runner can't reach the owner's host (not an outside web page) is unaffected.
    expect(r19d(["Open Settings → Server and runner → Updates."], { triedFirst: "I can't reach the owner's host from the runner." })).toEqual([]);
    // Keys, pronouns and the card's own options after a verb on an outside site are not controls there.
    expect(r19d(['Open https://dash.cloudflare.com (opened 2026-12-22, shows "Overview"), press Enter, then press Done.'], { options: ["Done"] })).toEqual([]);
  });

  it("judges a later step that names no site as on the site of the step before it (round 1, Rex)", () => {
    const opened = 'Open https://dash.cloudflare.com/profile/api-tokens (opened 2026-12-22, shows "API Tokens").';
    expect(r19d([opened, "Press the Create Token button."]).map((f) => f.step)).toEqual([2]);
    expect(r19d([opened, "click continue."]).map((f) => f.step)).toEqual([2]);
    expect(r19d([opened, 'Press "Create Token" (opened 2026-12-22, shows "Create Token").'])).toEqual([]);
    // A step back on Boss Man's own screens ends the run, and a Boss Man control or card option is Boss Man's.
    expect(r19d([opened, "Open Settings → Secrets and press Save."])).toEqual([]);
    expect(r19d([opened, "Press Approve on the card."])).toEqual([]);
    expect(r19d([opened, "Press Done."], { options: ["Done"] })).toEqual([]);
  });

  it("leaves Boss Man cards that mention a screenshot or the owner not seeing a link as before (round 1, Rex and Jane)", () => {
    const bossMan = [
      "Open the Runs page; if you can't see the link to the run, send a screenshot of the page.",
      "Open Settings → Secrets; the screenshot on this ticket shows where Save is. Press Save.",
    ];
    expect(r19d(bossMan)).toEqual([]);
    expect(r19d(["Open Settings → Secrets and press Save."], { question: "We can't open the Settings page from the runner.", triedFirst: "I can't open the Settings page: agents have no owner login." })).toEqual([]);
    const ask = checkAsk({
      triedFirst: "I can't open the Settings page: agents have no owner login, so the owner saves the key.",
      why: "Boss Man can then use the key.",
      minutes: 2,
      ownerMustDo: true,
      steps: ["Open Settings → Secrets and press Save."],
      options: ["Done"],
      serverHost: SERVER,
    });
    expect(ask.error).toBeNull();
  });
});

describe("R19d criterion 2: citing a screenshot requires quoting its words with date", () => {
  it.each([
    ["owner's screenshot without quote or date", "Your screenshot shows a contact support link — click it."],
    ["screenshot id without quote", "In screenshot 11223344 (2026-12-12), click the contact support link."],
    ["screenshot quote without date", 'From the screenshot, it says "Please contact support for more information." — click it.'],
    ["seen: tag without quote or date", `Open https://dash.cloudflare.com (seen: ${IMG}).`],
    ["dated screenshot note without quote", "Screenshot (2026-12-12) shows the suspension notice and a support link."],
  ])("refuses %s", (_name, step) => {
    const found = r19d([step]);
    expect(found).toHaveLength(1);
    expect(found[0]!.problem).toContain("cites a screenshot");
    expect(found[0]!.problem).toContain("exact words");
  });

  it("passes when the step citing the screenshot includes its quoted words and date", () => {
    expect(r19d(['Your screenshot (11223344, 2026-12-12) says "Access to your account has been suspended. Please contact support for more information."'])).toEqual([]);
    expect(r19d([`Open https://dash.cloudflare.com (seen: ${IMG}). Screenshot opened 2026-12-12 shows "Create Token"; press "Create Token".`])).toEqual([]);
  });

  it("does not mistake asking the owner for a screenshot as citing one", () => {
    expect(r19d(["Open https://support.example.com/appeal and send a screenshot of the first screen."])).toEqual([]);
    expect(r19d(["Open https://support.example.com/appeal and attach the screenshot of what you see."])).toEqual([]);
  });
});

describe("R19d criterion 3: unopenable page (needs sign-in or browser fails)", () => {
  const FIRST_LINE_SIGNIN = "Nobody on our side can open GitHub's appeal page because it needs a sign-in.";
  const FIRST_LINE_BROWSER = "Nobody on our side can open the portal because the headless browser fails.";
  const SHOT_STEP = "Open https://support.github.com/contact/cannot_sign_in and send a screenshot of the first screen.";

  it("passes when the card's first line says nobody can open it, step 1 asks for a screenshot of the first screen, and no later steps are given", () => {
    for (const question of [FIRST_LINE_SIGNIN, FIRST_LINE_BROWSER]) {
      expect(r19d([SHOT_STEP], { question })).toEqual([]);
      // Also passes the full checkAsk pipeline without R19/R19c/R32 demanding a checkpoint or not-seen tag on an unopened page.
      const ask = checkAsk({
        question,
        triedFirst: "Tried opening the address in the runner browser; it only showed Loading without a login.",
        why: "We need to see the real first screen before writing the next step.",
        minutes: 2,
        ownerMustDo: true,
        steps: [SHOT_STEP],
        options: ["Sent screenshot", "Can't open it"],
        serverHost: SERVER,
      });
      expect(ask.error).toBeNull();
    }
  });

  it("refuses when the unopenable notice is not on the card's first line", () => {
    const question = "Please help with the GitHub appeal.\nNobody on our side can open the page because it needs a sign-in.";
    const found = r19d([SHOT_STEP], { question });
    expect(found).toHaveLength(1);
    expect(found[0]!.problem).toContain("card's first line");
  });

  it("passes a fully quoted card whose triedFirst says the page is behind a login (round 1, Rex)", () => {
    const steps = ['Open https://support.github.com/contact/cannot_sign_in (opened 2026-12-22, shows "Unable to sign in") and click the "Unable to sign in" link.'];
    expect(r19d(steps, { question: "Send GitHub's appeal form.", triedFirst: "The form behind a sign-in is GitHub's; its first page opens without one, so I quoted it." })).toEqual([]);
  });

  it("refuses when the card says it can't be opened only in triedFirst and not on the first line", () => {
    const found = r19d([SHOT_STEP], {
      question: "Please send a screenshot of the appeal page.",
      triedFirst: "Tried opening the appeal page, but the headless browser failed.",
    });
    expect(found).toHaveLength(1);
    expect(found[0]!.problem).toContain("card's first line");
  });

  it("refuses when step 1 does not ask the owner for a screenshot of the first screen", () => {
    const found = r19d(["Open https://support.github.com/contact/cannot_sign_in and sign in."], { question: FIRST_LINE_SIGNIN });
    expect(found).toHaveLength(1);
    expect(found[0]!.problem).toContain("screenshot of the first screen");
  });

  it("refuses steps for later screens until the owner sends the first screenshot", () => {
    const found = r19d([SHOT_STEP, 'Select "Sign-in issues" and paste the appeal text.'], { question: FIRST_LINE_SIGNIN });
    expect(found.map((f) => f.step)).toEqual([2]);
    expect(found[0]!.problem).toContain("later screen");
  });

  it("refuses step 1 when it asks for a screenshot but also names a button or later screen on the unopened page", () => {
    const withButton = r19d(
      ['Open https://support.github.com/contact/cannot_sign_in, send a screenshot of the first screen, then click "Submit" (2026-12-22).'],
      { question: FIRST_LINE_SIGNIN },
    );
    expect(withButton).toHaveLength(1);
    expect(withButton[0]!.problem).toContain("button, link, field or later screen");

    const withLater = r19d(
      ["Open https://support.github.com/contact/cannot_sign_in and send a screenshot of the confirmation page after you submit."],
      { question: FIRST_LINE_SIGNIN },
    );
    expect(withLater).toHaveLength(1);
    expect(withLater[0]!.problem).toContain("later screen");
  });

  it("is overridable by the CEO, like R19 and R32", () => {
    expect(NOT_OVERRIDABLE.has("R19d")).toBe(false);
  });
});

// Round 2 (Rex, Dougal and Jane): each reviewer's card, and the nearest one that must go the other way.
describe("R19d round 2: names that start like a key, the owner's server, Boss Man's own screens and outages", () => {
  const OPENED = 'Open https://github.com/example/site/settings (opened 2026-12-22, shows "Actions") and click "Actions".';
  const TOKEN = 'Open https://dash.cloudflare.com/profile/api-tokens (opened 2026-12-22, shows "Create Token") and press "Create Token".';
  const block = (c: string) => `\n\`\`\`sh host="${SERVER}" as="login"\n${c}\n\`\`\``;

  it.each([
    "On GitHub, click Delete repository.",
    'On GitHub, press "Delete this repository".',
    "On GitHub, click Delete.",
    "On GitHub, press Delete.",
    "On GitHub, press **Delete this repository**.",
    "On Cloudflare, select Command palette.",
    "On GitHub, press Return to dashboard.",
    "On GitHub, press Enter then click Tab settings.",
  ])("refuses a control whose name starts like a key: %s", (step) => {
    expect(r19d([step])).toHaveLength(1);
    // The same button named in the step after the one that opened the site.
    if (step.includes("repository")) expect(r19d([OPENED, step.replace("On GitHub, ", "Then ")]).map((f) => f.step)).toEqual([2]);
  });

  it.each(["press Enter", "press Enter to search", "hit Esc", "press the Delete key", "press Ctrl+F", "press `Ctrl+Shift+R`", "press Tab twice", "press Y"])("still takes a key press as a key: %s", (key) => {
    expect(r19d([`On GitHub, ${key}.`])).toEqual([]);
  });

  it.each([
    ["the question", [OPENED], "Turn Actions on? The GitHub page needs a sign-in."],
    ["a step", [OPENED.replace(" and click", "; the page needs your sign-in. Click")], "Turn Actions on?"],
    ["a step's condition", ['Open https://github.com/example/site/settings. If it is behind a sign-in, sign in. Then click "Actions" (opened 2026-12-22, shows "Actions").'], "Turn Actions on?"],
  ])("passes a card that quotes dated words and mentions a sign-in in %s", (_where, steps, question) => {
    expect(r19d(steps, { question })).toEqual([]);
  });

  it.each([
    "Nobody on our side can open the page. Turn Actions on?",
    "We can't open the GitHub page. Turn Actions on?",
    "We can’t open the GitHub page. Turn Actions on?",
    "Boss Man can't open the GitHub page. Turn Actions on?",
    "I couldn't open the page. Turn Actions on?",
  ])("still holds a quoted card that says outright we can't open the page: %s", (question) => {
    expect(r19d([OPENED], { question })[0]!.problem).toContain("screenshot of the first screen");
  });

  it("still holds an unquoted card whose question says the page needs a sign-in", () => {
    expect(r19d(["Open https://github.com/example/site/settings."], { question: "Turn Actions on? The page needs a sign-in." })).toHaveLength(1);
  });

  it("leaves a step on the owner's own server alone, on a card and in ownerSetup", () => {
    const today = new Date().toISOString().slice(0, 10);
    const from = `(not seen: ${DOC}, ${today}; not yet confirmed)`;
    const create = `Open https://dash.cloudflare.com ${from}. You should see "example.com" listed (opened ${today}). Press "Create Token".`;
    const look = `Check the tunnel and paste back what it prints.${block("docker ps --filter name=cloudflared")}`;
    const card = (steps: string[]) =>
      checkAsk({
        question: "Set up the tunnel token?",
        triedFirst: "Agents have no login to the owner's account, so the owner does this.",
        why: "The site gets its own address.",
        minutes: 5,
        ownerMustDo: true,
        steps,
        options: ["Done", SCREEN_DIFFERENT_OPTION],
        serverHost: SERVER,
        proof: "not rehearsed: the owner's own token, which no agent holds",
      }).error;
    for (const token of ["the token", "the Cloudflare token"]) {
      const mark = token === "the token" ? "" : ` ${from}. You should see "TUNNEL" there`;
      const edit = `Open the settings file on the server and paste ${token} into the CLOUDFLARE_TUNNEL_TOKEN line of /srv/bossman/.env${mark}.${block("nano /srv/bossman/.env")}`;
      expect(card([create, edit, look])).toBeNull();
      expect(ownerSetupWriteCheck([create, edit, look], { options: ["Done", SCREEN_DIFFERENT_OPTION], serverHost: SERVER }, { byCeo: false }).error).toBeNull();
    }
    // A file on the server with no command block, and the step after it.
    expect(r19d([TOKEN, "On the server, run `nano /srv/bossman/.env` and put the token in the TUNNEL_TOKEN= line. Save with Ctrl+O.", "Then press Restart."])).toEqual([]);
    // A command block does not excuse a button on a site the step names.
    expect(r19d([`On GitHub, click Archive repository.${block("docker ps")}`])).toHaveLength(1);
    expect(r19d(["On GitHub, paste the token into the DEPLOY_TOKEN field."])).toHaveLength(1);
    expect(r19d([TOKEN, "Paste the name into the Token name field."]).map((f) => f.step)).toEqual([2]);
  });

  it("takes a vendor's name on a real Boss Man path as Boss Man's own control", () => {
    const tick = 'Open Settings → Server and runner → Limits and checks and tick "Rebuild waiting merges when main moves", so GitHub merges sooner.';
    expect(r19d([tick])).toEqual([]);
    expect(r19d([TOKEN, tick, "Press Save."])).toEqual([]);
    expect(r19d([tick], { question: "Tick the GitHub box? Agents can't open the Settings page." })).toEqual([]);
    // GitHub has a Settings menu too, and a step can go to both.
    for (const github of ["On GitHub, open Settings → Secrets.", "In your GitHub repository, open Settings → Secrets.", "Open Settings → Secrets and press Save, then on GitHub click Archive repository."]) expect(r19d([github])).toHaveLength(1);
  });

  it.each([
    ["the question", "Open Settings → Secrets and press Save.", "Save the token? Agents can't open the Settings page."],
    ["the Settings step", "Agents can't open the Settings page: open Settings → Secrets and press Save.", "Save the token?"],
    ["the question, about a page that needs a sign-in", "Open Settings → Secrets and press Save.", "Save the token? The Secrets page needs your sign-in."],
  ])("ignores a can't-open sentence about a Boss Man screen in %s, on a card with outside steps", (_where, save, question) => {
    expect(r19d([TOKEN, save], { question })).toEqual([]);
  });

  it("still holds a mixed card that says the outside page can't be opened", () => {
    const save = "Open Settings → Secrets and press Save.";
    for (const question of ["Agents can't open the Cloudflare page. Save the token?", "Agents can't open GitHub's Settings page. Save the token?", "Agents can't open the page, so save it in Settings → Secrets?"]) {
      expect(r19d([TOKEN, save], { question }).map((f) => f.step)).toEqual([1, 2]);
    }
    // With no step on Boss Man's screens and nothing quoted, "the Settings page" is the outside site's own.
    expect(r19d(["Open https://github.com/example/site/settings."], { question: "Agents can't open the Settings page." })).toHaveLength(1);
  });

  it.each(["Visitors can't reach the site. Fix its DNS record?", "The public site is down and nobody can reach the site. Fix its DNS record?", "Customers on mobile still can't open the contact form. Fix its DNS record?", "We can't reach the site either. Fix its DNS record?"])(
    "does not read an outage as a page we couldn't open: %s",
    (question) => {
      expect(r19d([TOKEN], { question })).toEqual([]);
      expect(r19d(['Open https://dash.cloudflare.com. You should see "example.com" listed.'], { question })).toEqual([]);
    },
  );
});

// Round 3 (Dougal): GitHub and Cloudflare have Settings → Secrets, Notifications and so on too, so a step is theirs
// however it names them, not only when it starts "On GitHub, …".
describe("R19d round 3: a Settings path on the vendor's own site", () => {
  it.each([
    // The seven reported.
    "Open Settings → Secrets and variables → Actions in your GitHub repository and paste the token into the Value field.",
    "Open Settings → Notifications on GitHub and untick Email.",
    "Go to Settings → Notifications in Cloudflare and press Add.",
    "Open Settings → Permissions in the GitHub app and press Save.",
    "Sign in to GitHub and open Settings → Secrets.",
    "Log in to GitHub, then open Settings → Notifications and untick Email.",
    "Go back to GitHub and open Settings → Secrets.",
    // The site after the path, said other ways.
    "Open Settings → Secrets on the repository's GitHub page.",
    "Open Settings → Secrets for your GitHub repository.",
    "Open Settings → Secrets under your GitHub account.",
    "Open Settings → Secrets (GitHub) and press Add.",
    "Open Settings → Secrets on **GitHub** and press Add.",
    "Open Settings → Secrets and press Save on GitHub.",
    // The site before it.
    "Log into GitHub and open Settings → Secrets.",
    "Once you are signed in to GitHub, open Settings → Secrets.",
    "After signing in to GitHub, open Settings → Secrets.",
    "Return to the GitHub tab and open Settings → Secrets.",
    "Still on GitHub, open Settings → Secrets.",
    "First open GitHub and go to Settings → Secrets.",
    "GitHub: open Settings → Secrets.",
    "GitHub → Settings → Secrets.",
    "Use the GitHub repository's Settings → Secrets.",
  ])("refuses: %s", (step) => {
    expect(r19d([step]).map((f) => f.step)).toEqual([1]);
  });

  it.each([
    "Open Settings → Server and runner → Limits and checks and tick Rebuild waiting merges when main moves, so GitHub merges sooner.",
    "Open Settings → Server and runner → Limits and checks → Rebuild waiting merges when main moves, so GitHub merges sooner.",
    "Open Settings → Secrets and paste the GitHub token into the Value field.",
    "Open Settings → Secrets and paste the token you made on GitHub.",
    "Open Settings → Secrets and paste the token made on GitHub.",
    "Paste the token you made on GitHub into Settings → Secrets and press Add.",
    "Copy the token from GitHub, open Settings → Secrets and press Add.",
    "Open Settings → Secrets and press Rotate on the GitHub token row.",
    "Open Settings → Secrets and add the token agents use to sign in to GitHub.",
    "Open Settings → Secrets and press Add, so Boss Man can log in to GitHub.",
    "Open Settings → Secrets in Boss Man for the GitHub repository and press Add.",
    "Open Settings → Secrets for the GitHub token and press Add.",
  ])("leaves a Boss Man step that mentions the vendor alone: %s", (step) => {
    expect(r19d([step])).toEqual([]);
  });

  // BOS-4370 moved the GitHub CI choice from Settings to each project's settings. The labels are read from the app's own
  // list, so a control that moves or goes can't leave this test on an old name.
  const projectLabels = [...new Set([...OWNER_FIELDS.Projects, ...OWNER_FIELDS.Config, ...OWNER_SECTIONS["Projects → Edit settings"]])].filter((l) => l.includes("GitHub"));

  it("leaves a project's own settings with GitHub in their name alone", () => {
    expect(projectLabels).toContain("GitHub CI");
    for (const label of projectLabels) {
      for (const step of [
        `Open Projects → Edit settings → ${label}.`,
        `Open Projects → Edit settings and set "${label}", then press Save.`,
        `Open Projects → Development → Config and set ${label}, then press Save.`,
        `Open Projects, press Edit settings next to the project and fill in the ${label} field.`,
      ]) {
        expect(r19d([step]), step).toEqual([]);
        // It also ends a run of steps on the outside site.
        const outside = 'Open https://github.com/example/site (opened 2026-12-22, shows "Archive repository") and press "Archive repository".';
        expect(r19d([outside, step, "Press Save."]), step).toEqual([]);
      }
    }
  });

  it.each([
    "On GitHub, open Projects → Edit settings and press Save.",
    "Open Projects → Edit settings in your GitHub repo and press Save.",
    "Open Projects → Edit settings and set GitHub CI to Off, then on GitHub click Archive repository.",
    "Open Projects → Edit settings and set GitHub CI to Off, then open https://github.com/example/site and press Archive.",
    "Open Projects → Edit settings and set GitHub CI to Off, then press Purge in Cloudflare.",
    "Open the Actions tab and press Re-run under GitHub CI.",
    "Open Projects → Roadmap and press Re-run under GitHub CI.",
  ])("still refuses a step on the vendor's site that borrows a project setting's words: %s", (step) => {
    expect(r19d([step]).map((f) => f.step)).toEqual([1]);
  });

  it("refuses the reported GitHub step on a whole card, and passes it once it quotes dated words", () => {
    const today = new Date().toISOString().slice(0, 10);
    const step = (opened: string) =>
      `Open Settings → Secrets and variables → Actions in your GitHub repository (not seen: ${DOC}, ${today}; not yet confirmed). You should see "example/site" at the top${opened}. Paste the token into the Value field.`;
    const error = (s: string) =>
      checkAsk({
        question: "Add the deploy token?",
        triedFirst: "Agents have no login to the owner's account, so the owner does this.",
        why: "The site can then publish itself.",
        minutes: 3,
        ownerMustDo: true,
        steps: [s],
        options: ["Done", SCREEN_DIFFERENT_OPTION],
        serverHost: SERVER,
      }).error;
    expect(error(step(""))).toContain("exact words");
    expect(error(step(` (opened ${today})`))).toBeNull();
  });
});

describe("R19d criterion 4: applies across raise_decision, reissue, escalate and ownerSetup", () => {
  it("ownerSetupWriteCheck enforces R19d at write time, while leaving pre-existing steps alone on move-to-review and go-live", () => {
    // These calls use the real clock, so the dates come from it (round 1: no fixed date against the real clock).
    const today = new Date().toISOString().slice(0, 10);
    const bad = [`Open https://dash.cloudflare.com/profile/api-tokens (not seen: ${DOC}, ${today}) and press Create Token. Not yet confirmed.`];
    const good = [`Open https://dash.cloudflare.com/profile/api-tokens (not seen: ${DOC}, ${today}) and press "Create Token" (opened ${today}, shows "Create Token"). Not yet confirmed.`];
    expect(ownerSetupWriteCheck(bad, {}, { byCeo: false }).error).toContain("exact words");
    expect(ownerSetupWriteCheck(good, {}, { byCeo: false })).toEqual({ error: null, override: null });
    // Pre-existing saved steps: strict:false (move to review) and mode:"raise" (go-live) leave R19d alone, like R32/R33.
    expect(ownerSetupWriteCheck(bad, {}, { byCeo: true, strict: false })).toEqual({ error: null, override: null });
    expect(checkOwnerSetup(bad, {}, "raise").soft.filter((f) => f.rule === "R19d")).toEqual([]);
    // Unopenable page in ownerSetup: first line says so + asks for screenshot passes; later step refused.
    const unopenableOk = ["Nobody on our side can open https://support.github.com/contact/cannot_sign_in (needs a sign-in); open it and send a screenshot of the first screen."];
    const unopenableBad = [...unopenableOk, "Then paste the appeal text into the form."];
    expect(ownerSetupWriteCheck(unopenableOk, {}, { byCeo: false })).toEqual({ error: null, override: null });
    expect(ownerSetupWriteCheck(unopenableBad, {}, { byCeo: false }).error).toContain("later screen");
  });

  let ctx: Awaited<ReturnType<typeof setupMcp>> | null = null;
  const clients: Client[] = [];

  async function setupMcp() {
    const { db, close } = await openPglite();
    const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
    await built.app.listen({ host: "127.0.0.1", port: 0 });
    const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
    const cookie = await signedInOwner(db);
    const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) =>
      built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
    const co = (await req("POST", "/api/companies", { name: "Quote Co" })).json() as { company: { id: string } };
    const companyId = co.company.id;
    const dev = (await req("POST", `/api/companies/${companyId}/agents`, { name: "Kit" })).json() as { id: string };
    const [ceo] = await db.select().from(agents).where(and(eq(agents.companyId, companyId), eq(agents.role, "ceo")));
    const project = (await req("POST", `/api/companies/${companyId}/projects`, { name: "Dev" })).json() as { id: string };
    const [ticket] = await db.insert(tickets).values({ companyId, projectId: project.id, title: "Appeal setup", systemState: "in_progress", assigneeAgentId: dev.id }).returning();
    const mcp = async (agentId: string) => {
      const token = await issueRunToken(db, { companyId, agentId, runId: randomUUID() });
      const c = new Client({ name: "t", version: "0" });
      await c.connect(new StreamableHTTPClientTransport(new URL(`http://${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
      clients.push(c);
      return c;
    };
    return { ...built, db, close, companyId, dev, ceo: ceo!, project, ticket: ticket!, mcp };
  }

  afterEach(async () => {
    await Promise.all(clients.splice(0).map((c) => c.close()));
    if (ctx) {
      await ctx.app.close();
      await ctx.close();
      ctx = null;
    }
  });

  const textOf = (r: unknown) => ((r as { content: Array<{ text: string }> }).content[0]?.text ?? "");
  const isErr = (r: unknown) => (r as { isError?: boolean }).isError === true;

  it("enforces R19d through the real MCP tools: raise_decision, reissue, escalate and update_ticket ownerSetup", async () => {
    ctx = await setupMcp();
    const devMcp = await ctx.mcp(ctx.dev.id);
    const ceoMcp = await ctx.mcp(ctx.ceo.id);
    const today = new Date().toISOString().slice(0, 10);

    const badStep = `Open https://dash.cloudflare.com/profile/api-tokens (not seen: ${DOC}, ${today}) and press Create Token. Not yet confirmed.`;
    const goodStep1 = `Open https://dash.cloudflare.com (not seen: ${DOC}, ${today}). You should see "example.com" listed. Not yet confirmed.`;
    const goodStep2 = `Open https://dash.cloudflare.com/profile/api-tokens (not seen: ${DOC}, ${today}) and press "Create Token" (opened ${today}, shows "Create Token"). Not yet confirmed.`;
    const bossManStep = "Open Settings → Secrets and press Save.";

    // 1. raise_decision: refused without quote+date, passes with quote+date, Boss Man screen still passes.
    const rBad = await devMcp.callTool({
      name: "raise_decision",
      arguments: {
        question: "Create an API token on Cloudflare?",
        options: ["Done", SCREEN_DIFFERENT_OPTION],
        recommended: "Done",
        recommendedWhy: "the token lets Boss Man manage DNS for the website",
        triedFirst: "Checked the docs; an agent has no login to the owner's Cloudflare account.",
        ownerMustDo: true,
        why: "Boss Man needs the token to manage DNS.",
        minutes: 3,
        steps: [goodStep1, badStep],
        needsAttachment: [SCREEN_DIFFERENT_OPTION],
      },
    });
    expect(isErr(rBad)).toBe(true);
    expect(textOf(rBad)).toContain("exact words");

    const rGood = await devMcp.callTool({
      name: "raise_decision",
      arguments: {
        question: "Create an API token on Cloudflare?",
        options: ["Done", SCREEN_DIFFERENT_OPTION],
        recommended: "Done",
        recommendedWhy: "the token lets Boss Man manage DNS for the website",
        triedFirst: "Checked the docs; an agent has no login to the owner's Cloudflare account.",
        ownerMustDo: true,
        why: "Boss Man needs the token to manage DNS.",
        minutes: 3,
        steps: [goodStep1, goodStep2],
        needsAttachment: [SCREEN_DIFFERENT_OPTION],
      },
    });
    expect(isErr(rGood)).toBe(false);

    const rBoss = await devMcp.callTool({
      name: "raise_decision",
      arguments: {
        question: "Save the secret in Boss Man?",
        options: ["Done", "Not now"],
        recommended: "Done",
        recommendedWhy: "the secret lets the runner authenticate",
        triedFirst: "Only the owner can type secrets into Settings.",
        ownerMustDo: true,
        why: "The secret lets the runner authenticate.",
        minutes: 2,
        steps: [bossManStep],
      },
    });
    expect(isErr(rBoss)).toBe(false);

    // 2. reissue (decisions action advise, outcome reissue): refuses unquoted outside button, accepts unopenable screenshot card.
    const [cardForReissue] = await ctx.db
      .insert(decisions)
      .values({
        companyId: ctx.companyId,
        kind: "question",
        question: "Old unclear Cloudflare card",
        options: ["Done", SCREEN_DIFFERENT_OPTION],
        recommendedOption: "Done",
        tier: "owner",
        raisedByAgentId: ctx.dev.id,
        context: { type: "question", advice: { state: "asking", at: new Date().toISOString() } },
      } as never)
      .returning();

    const reissueBad = await ceoMcp.callTool({
      name: "decisions",
      arguments: {
        action: "advise",
        id: cardForReissue!.id,
        outcome: "reissue",
        question: "Create an API token on Cloudflare?",
        options: ["Done", SCREEN_DIFFERENT_OPTION],
        recommended: "Done",
        triedFirst: "Rewording the card; an agent has no login to Cloudflare.",
        ownerMustDo: true,
        openingWhy: "Boss Man needs the token.",
        minutes: 3,
        steps: [goodStep1, badStep],
        needsAttachment: [SCREEN_DIFFERENT_OPTION],
      },
    });
    expect(isErr(reissueBad)).toBe(true);
    expect(textOf(reissueBad)).toContain("exact words");

    const reissueUnopenable = await ceoMcp.callTool({
      name: "decisions",
      arguments: {
        action: "advise",
        id: cardForReissue!.id,
        outcome: "reissue",
        question: "Nobody on our side can open GitHub's appeal page because it needs a sign-in.",
        options: ["Sent screenshot", "Can't open it"],
        recommended: "Sent screenshot",
        recommendedWhy: "the real first screen is needed before the appeal steps can be written",
        triedFirst: "Tried opening the appeal page without a login; it only shows Loading.",
        ownerMustDo: true,
        openingWhy: "We need the real first screen before writing the appeal steps.",
        minutes: 2,
        steps: ["Open https://support.github.com/contact/cannot_sign_in and send a screenshot of the first screen."],
        needsAttachment: ["Sent screenshot"],
      },
    });
    expect(isErr(reissueUnopenable)).toBe(false);

    // 3. escalate (decisions action escalate): refuses unquoted outside button and later steps on an unopenable card; accepts clean screenshot ask.
    const [cardForEscalateQuote] = await ctx.db
      .insert(decisions)
      .values({
        companyId: ctx.companyId,
        kind: "question",
        question: "Create an API token on Cloudflare?",
        options: ["Done", SCREEN_DIFFERENT_OPTION],
        recommendedOption: "Done",
        tier: "ceo",
        forAgentId: ctx.ceo.id,
        raisedByAgentId: ctx.dev.id,
        context: {
          type: "question",
          ladder: { rung: "ceo", since: new Date().toISOString(), minutes: 60, about: [], hops: [] },
        },
      } as never)
      .returning();

    const escBadQuote = await ceoMcp.callTool({
      name: "decisions",
      arguments: {
        action: "escalate",
        id: cardForEscalateQuote!.id,
        triedFirst: "Checked the docs; an agent has no login to the owner's Cloudflare account.",
        ownerMustDo: true,
        openingWhy: "Boss Man needs the token.",
        minutes: 3,
        steps: [goodStep1, badStep],
      },
    });
    expect(isErr(escBadQuote)).toBe(true);
    expect(textOf(escBadQuote)).toContain("exact words");

    const [cardForEscalate] = await ctx.db
      .insert(decisions)
      .values({
        companyId: ctx.companyId,
        kind: "question",
        question: "Nobody on our side can open GitHub's appeal page because it needs a sign-in.",
        options: ["Sent screenshot", "Can't open it"],
        recommendedOption: "Sent screenshot",
        tier: "ceo",
        forAgentId: ctx.ceo.id,
        raisedByAgentId: ctx.dev.id,
        context: {
          type: "question",
          ladder: { rung: "ceo", since: new Date().toISOString(), minutes: 60, about: [], hops: [] },
        },
      } as never)
      .returning();

    const escBadLater = await ceoMcp.callTool({
      name: "decisions",
      arguments: {
        action: "escalate",
        id: cardForEscalate!.id,
        triedFirst: "Tried opening the appeal page; it needs the owner's sign-in.",
        ownerMustDo: true,
        openingWhy: "We need a screenshot of the first screen.",
        minutes: 2,
        steps: [
          "Open https://support.github.com/contact/cannot_sign_in and send a screenshot of the first screen.",
          "Then click Contact support and paste the appeal.",
        ],
      },
    });
    expect(isErr(escBadLater)).toBe(true);
    expect(textOf(escBadLater)).toContain("later screen");

    const escOk = await ceoMcp.callTool({
      name: "decisions",
      arguments: {
        action: "escalate",
        id: cardForEscalate!.id,
        triedFirst: "Tried opening the appeal page; it needs the owner's sign-in.",
        ownerMustDo: true,
        openingWhy: "We need a screenshot of the first screen.",
        minutes: 2,
        steps: ["Open https://support.github.com/contact/cannot_sign_in and send a screenshot of the first screen."],
      },
    });
    expect(isErr(escOk)).toBe(false);

    // 4. update_ticket ownerSetup: refuses unquoted outside button, accepts quoted+dated step and Boss Man step.
    const setupBad = await devMcp.callTool({
      name: "update_ticket",
      arguments: {
        ticketId: ctx.ticket.id,
        reason: "Add owner setup steps",
        ownerSetup: badStep,
        ownerSetupWhy: "Adds the Cloudflare token.",
        ownerSetupIfSkipped: "DNS updates stay off.",
      },
    });
    expect(isErr(setupBad)).toBe(true);
    expect(textOf(setupBad)).toContain("exact words");

    const setupGood = await devMcp.callTool({
      name: "update_ticket",
      arguments: {
        ticketId: ctx.ticket.id,
        reason: "Add quoted owner setup steps",
        ownerSetup: `${goodStep2}\n${bossManStep}`,
        ownerSetupWhy: "Adds the Cloudflare token.",
        ownerSetupIfSkipped: "DNS updates stay off.",
      },
    });
    expect(isErr(setupGood)).toBe(false);
  });
});
