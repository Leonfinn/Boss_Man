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
    const steps = ['Open https://support.github.com/contact/cannot_sign_in (owner\'s screenshot opened 2026-12-22 shows "Unable to sign in") and click the "Unable to sign in" link.'];
    expect(r19d(steps, { question: "Send GitHub's appeal form.", triedFirst: "The page is behind a sign-in, so I worked from the owner's screenshot." })).toEqual([]);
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
