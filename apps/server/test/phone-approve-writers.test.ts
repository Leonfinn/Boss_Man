// BOS-243 rule 1: every code path that writes a decision card is classified for phone Approve. Only an
// agent's own plain raise_decision with an approveSummary is eligible. The guard at the bottom fails when a
// writer is added or removed anywhere in src/, so a new one has to be classified here first.
import { randomBytes, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { decisions, runners, ticketDependencies } from "../src/db/schema.js";
import { raiseMergeStuck, raiseOwnerTodo } from "../src/services/decisions.js";
// decisions.ts keeps its permission option private.
const ALLOW = "Allow once";
import { phoneApprovable } from "../src/services/phone-approve.js";

let ctx: { close: () => Promise<void> } | undefined;
afterEach(async () => {
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false });
  ctx = { close: async () => (await built.app.close(), await close()) };
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json();
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json();
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Web" })).json();
  const ticket = (await req("POST", `/api/projects/${project.id}/tickets`, { title: "Website" })).json();
  return { ...built, db, req, company, ceo, worker, ticket };
}

type Row = typeof decisions.$inferSelect;
/** Eligible as written, and whether it would still be refused even if it carried an approveSummary. */
async function classify(db: Awaited<ReturnType<typeof setup>>["db"], id: string) {
  const [d] = await db.select().from(decisions).where(eq(decisions.id, id));
  const blocker = (await db.select().from(ticketDependencies).where(eq(ticketDependencies.blockerDecisionId, id))).length > 0;
  const withSummary: Row = { ...d!, context: { ...(d!.context as object), approveSummary: "Do the recommended thing" } };
  return { eligible: phoneApprovable(d!, blocker), evenWithSummary: phoneApprovable(withSummary, blocker) };
}

describe("rule 1: every writer of a decision card is classified", () => {
  it("raise_decision: eligible only as a plain question with a summary", async () => {
    const c = await setup();
    const base = { companyId: c.company.id, agentId: c.worker.id, options: ["Yes", "No"], recommended: "Yes", triedFirst: "Tried it myself first." };
    // raise() keeps ordering links only to open cards in the same company (BOS-625), so link to a real one.
    const other = await c.decisions.raise({ ...base, question: "The card to do first" });
    const cases: Array<[string, Partial<Parameters<typeof c.decisions.raise>[0]>, boolean]> = [
      ["plain with summary", { approveSummary: "Do it" }, true],
      ["plain without summary", {}, false],
      ["blocks a ticket", { approveSummary: "Do it", blocksTicketId: c.ticket.id }, false],
      ["steps", { approveSummary: "Do it", steps: ["Click"] }, false],
      ["ownerMustDo", { approveSummary: "Do it", ownerMustDo: true, steps: ["Click"] }, false],
      ["stillNeeded", { approveSummary: "Do it", stillNeeded: "The price changed." }, false],
      ["sets up an add-on (BOS-522, closes itself)", { approveSummary: "Do it", setsUp: "ntfy" }, false],
      ["a plan (BOS-531 submit_plan)", { approveSummary: "Do it", plan: "Step 1" }, false],
      // BOS-551 ordering: "do after" another card must not be skipped by a lock-screen tap; "do before"
      // and "resets on restart" only order other cards around this one.
      ["do after another card (BOS-551)", { approveSummary: "Do it", doAfter: [{ decisionId: other.id, label: "Update first" }] }, false],
      ["do before another card (BOS-551)", { approveSummary: "Do it", doBefore: [{ decisionId: other.id, label: "Then this" }] }, true],
      ["resets on restart (BOS-551)", { approveSummary: "Do it", resetsOnRestart: true }, true],
      ["no agent (Boss Man's own notices in app.ts)", { approveSummary: "Do it", agentId: null }, false],
    ];
    for (const [name, extra, eligible] of cases) {
      const d = await c.decisions.raise({ ...base, question: name, ...extra });
      expect([name, (await classify(c.db, d.id)).eligible]).toEqual([name, eligible]);
    }
  });

  it("the Scrum Master's raise_decision always blocks its ticket", async () => {
    const c = await setup();
    const d = await c.decisions.raise({ companyId: c.company.id, agentId: c.worker.id, question: "SM ask", options: ["Yes", "No"], recommended: "Yes", blocksTicketId: c.ticket.id, approveSummary: "Do it" });
    expect(await classify(c.db, d.id)).toEqual({ eligible: false, evenWithSummary: false });
  });

  it("owner to-dos, merge-stuck cards, CEO reissues, undelivered permissions and alerts never are, even with a summary", async () => {
    const c = await setup();
    const todo = await raiseOwnerTodo(c.db, { companyId: c.company.id, question: "Apply it", key: `todo:${randomUUID()}`, steps: ["Do it"], ofDecisionId: randomUUID(), raisedByAgentId: c.worker.id });
    expect((await c.db.select().from(decisions).where(eq(decisions.id, todo!.id)))[0]!.context).toMatchObject({ ownerMustDo: true });
    const [stuck] = await raiseMergeStuck(c.db, { id: c.ticket.id, title: "Website", companyId: c.company.id }, "timed out");

    const orig = await c.decisions.raise({ companyId: c.company.id, agentId: c.worker.id, question: "Unclear?", options: ["Yes", "No"], recommended: "Yes", approveSummary: "Do it" });
    await c.req("POST", `/api/decisions/${orig.id}/ask-advice`, {});
    const re = await c.decisions.advise({ id: orig.id, companyId: c.company.id, agentId: c.ceo.id, outcome: "reissue", question: "Clearer?", options: ["Yes", "No"], recommended: "Yes", recommendedWhy: "the clearer question keeps the same answer", triedFirst: "The CEO looked into it." });

    // A permission answered while its runner is offline leaves a "couldn't reach the runner" notice.
    const [runner] = await c.db.insert(runners).values({ companyId: c.company.id, tokenHash: randomUUID() }).returning();
    const [perm] = await c.db.insert(decisions).values({ companyId: c.company.id, kind: "permission", question: "Run rm?", options: [ALLOW, "Deny"], recommendedOption: ALLOW, raisedByAgentId: c.worker.id, context: { type: "permission", runnerId: runner!.id, runId: randomUUID(), requestId: "q1" } }).returning();
    await c.decisions.answer(perm!.id, ALLOW);
    const [undelivered] = await c.db.select().from(decisions).where(eq(decisions.dedupeKey, `undelivered:${perm!.id}`));

    const alert = await c.alerts.raise({ companyId: c.company.id, question: "Something is stuck", raisedByAgentId: c.worker.id } as Parameters<typeof c.alerts.raise>[0]);

    for (const [name, id] of [
      ["owner to-do", todo!.id],
      ["merge stuck", stuck!.id],
      ["CEO reissue (carries advice)", re!.id],
      ["the original after reissue", orig.id],
      ["undelivered permission notice", undelivered!.id],
      ["permission", perm!.id],
      ["alert ladder", (alert as { id: string }).id],
    ] as const) {
      expect([name, await classify(c.db, id)]).toEqual([name, { eligible: false, evenWithSummary: false }]);
    }
  });
});

/**
 * Every place in src/ that writes a decision card, and why it can't be phone-approved. Counts are per
 * file and per pattern; a change means a writer was added or removed and must be classified here.
 * Beyond the reason given, none of them stores an approveSummary (checked below), which rule 1 needs.
 */
const WRITERS: Record<string, { counts: Record<string, number>; why: string }> = {
  "src/main.ts": { counts: { raise: 5 }, why: "BOS-4470: the branch clashes prune passes alerts.raise to branch-clashes.ts, raising one CEO card when the clash records pass their 10 MB ceiling (no raising agent, no approveSummary);BOS-4755: the runner events prune passes alerts.raise to housekeeping.ts, raising one CEO card when runner_events passes its 8 GB ceiling (no raising agent, no approveSummary);BOS-3206: the one-time cost-repair hook passes alerts.raise to cost-repair.ts, so a held or failed correction raises one CEO card instead of skipping silently (the card is raised at first promotion, not by an agent; no approveSummary); BOS-3609: the one-time run-source repair hook passes alerts.raise to run-source-repair.ts, raising one CEO card when past runs can't be moved to a source that serves their model (raised at first promotion, not by an agent; no approveSummary); BOS-4032: the runner-budget hook passes alerts.raise to check-limit.ts's runnerBudgetWatch (no raising agent, no approveSummary)" },
  "src/services/check-limit.ts": { counts: { raise: 2 }, why: "BOS-4032: runner_memory_over (tier ceo, dedupe key, clears itself when the runners fit the machine; raised by the launcher's budget report, no raising agent, no approveSummary: only the owner can change the host's .env or the run limits); BOS-4103: reserved_memory_near (tier ceo, dedupe key, clears itself when the server and database are under 70% of their limits; raised by the same report, no raising agent, no approveSummary: only the owner can restart the server or change the host's .env)" },
  "src/app.ts": { counts: { raise: 28 }, why: "alerts.raise (tier ceo, ladder; the release-result watch's unreadable-list alert (BOS-4769, release_result_watch_unreadable, no raising agent, no approveSummary); the ChatGPT sign-in passes alerts.raise to chatgpt-signin.ts (BOS-4885, no raising agent, no approveSummary);the runner OOM kill alert (BOS-4036, runner_oom_kill, from the runner's cgroup counter, no raising agent, no approveSummary);the Google-agents-stopped card (BOS-4616, google_agy_stopped, from the runner's reading, stops at the CEO, or google_agy_stopped_owner to the owner while the CEO can't act; no raising agent, no approveSummary);the Google signed-out card (BOS-3379, google_signin, from the runner's reading, no raising agent: only the owner can sign in to their Google Account); the host-warning hook passes alerts.raise to host-warnings.ts (BOS-2674, no raising agent);the run-error retry's CEO cards (BOS-2357, repeated_failure, no option to approve);the cost sanity check's cost_out_of_band alert hook, BOS-1866, no raising agent, one option;the GitHub call counts alert hook (BOS-4245, github_calls_refused and github_calls_table_size: tier ceo, ladder, no raising agent, no approveSummary);the GitHub rate-limit alert hook (BOS-4319, github_rate_limited: tier ceo, ladder, no raising agent, no approveSummary);the leftover CI branch sweep alert hook (BOS-4308, ci_branch_sweep: tier ceo, ladder, no raising agent, no approveSummary);the GitHub watcher's one-card-per-failure alert hook, BOS-1393; incl. the second-refusal account_limit card (BOS-1438), the owner-replies hook, BOS-425, the watchdog's alertCeo hook, the server-health hook, the OpenCode VACUUM alert, BOS-595's feature_no_ticket card, the runner watch's runner-offline alert and the deploy-tag alert hook, DR-033, one option; the landing-turn-late (BOS-2359) and merge-failure repeat (BOS-1461) alerts are stuck-work faults since BOS-3247 and no longer raise here) and decisionsSvc.raise with agentId null (the sign-off merge-failed card moved to startLanding; BOS-3269 moved the import checklist card to the company's 'Finish moving in' list, so the import raises no card here). BOS-3249 moved the daily-backup and host-warning cards off alerts.raise to ledger.raiseFault (a fault-keyed card, still no raising agent); the token-expiry hook (BOS-2825) passes alerts.raise to token-expiry.ts's owner card, no raising agent, no approveSummary; the model-price hold hook (BOS-3485) raises the held-price card (a fetched price that moved more than 2x) with alerts.raise, no raising agent, decided by the CEO with the model_prices tool (apply or keep), so it has no approveSummary and no phone approval; the same price service raises the unreadable-price-list card (BOS-3485, price_source_unread) with alerts.raise, no raising agent, no option to approve, closes itself once the list is read" },
  "src/services/chatgpt-signin.ts": { counts: { raise: 1 }, why: "BOS-4885: deps.raise is app.ts's alerts.raise: the ChatGPT signed-out card (chatgpt_signin, from the runner's reading, no raising agent, no approveSummary: only the owner can sign in to their ChatGPT account), closes itself" },
  "src/services/daily-backup.ts": { counts: { raise: 1 }, why: "deps.raise is app.ts's alerts.raise: the daily-backup stale alert (BOS-2176), no raising agent, one option" },
  "src/services/host-warnings.ts": { counts: { raise: 1 }, why: "deps.raise is app.ts's alerts.raise: the host_warning alert (BOS-2674), a warning that lasted 2+ host reports; its owner notice (BOS-2721) now goes through owner-follow-up.ts (BOS-3397); no raising agent, ladder key, closes itself" },
  "src/services/owner-follow-up.ts": { counts: { raise: 1 }, why: "the one helper for every *_owner follow-up notice (BOS-3397, host_warning_owner and idle_slots_owner): deps.raise is app.ts's alerts.raise, raised only while the CEO's card is unanswered and no ticket names the cause; no raising agent, no approveSummary, closes itself" },
  "src/services/stuck-ledger.ts": { counts: { raise: 3 }, why: "deps.alerts is app.ts's alert ladder (DR-085, BOS-3245): the fault / fault_owner card (one per fault key, no raising agent, \"Got it\"/not-a-fault options, closes itself through clearWhen), the CEO's one flood-cap alert, and (BOS-3249) the detector fault shape that raises an existing kind's card through raiseFault with a fault key (also no raising agent, no approveSummary)" },
  "src/services/stuck-ledger-readback.ts": { counts: { raise: 1 }, why: "BOS-3249: trendUp raises the trend-up fault through the deps.raise callback stuck-ledger.ts passes in (the ledger's fault shape, keyed per pile, no raising agent, no approveSummary), never by importing the ladder itself" },
  "src/services/stuck-ledger-folders.ts": { counts: { raise: 1 }, why: "BOS-3548: folderOverCeiling raises the folder-over-ceiling fault through the deps.raise callback stuck-ledger.ts passes in (the ledger's fault shape, keyed per folder, no raising agent, no approveSummary), never by importing the ladder itself" },
  "src/services/stuck-ledger-funding.ts": { counts: { raise: 1 }, why: "BOS-3392: fundingFigureMismatch raises the funding-figure-mismatch fault through the deps.raise callback stuck-ledger.ts passes in (the ledger's fault shape, keyed per account, no raising agent, no approveSummary), never by importing the ladder itself" },
  "src/services/stuck-ledger-daily-install.ts": { counts: { raise: 1 }, why: "BOS-4225: dailyInstallFaults raises the daily-install-stale fault through the deps.raise callback stuck-ledger.ts passes in (the ledger's fault shape, keyed per company, no raising agent, no approveSummary), never by importing the ladder itself" },
  "src/services/server-health.ts": { counts: { raise: 1 }, why: "deps.raise is app.ts's alerts.raise: alert kinds server_memory / server_freezes, ladder key, no raising agent" },
  "src/mcp.ts": { counts: { raise: 2 }, why: "raise_decision: the one eligible path, when plain and with an approveSummary; submit_plan (BOS-531: blocksTicketId and plan, never eligible)" },
  "src/services/watchdog.ts": { counts: { raise: 1 }, why: "the Scrum Master's raise_decision always blocks its ticket (ticketId, blocker)" },
  "src/services/agents.ts": { counts: { insert: 6 }, why: "kind approval: hire, model_change, instructions, team_plan, rename, standing_rules (CEO rules change)" },
  "src/services/alert-ladder.ts": { counts: { insert: 1 }, why: "tier ceo with a ladder key" },
  "src/services/chat-report-back.ts": { counts: { insert: 1, question: 1 }, why: "raiseReportCard (BOS-3690): the report-ready card raised when an asked-for-in-chat ticket closes (kind question, tier owner, no raising agent, one \"Got it\" option, deduped on ticket and close; never phone-approved against the chat wake)" },
  "src/services/ci-identity-card.ts": { counts: { todo: 1 }, why: "the second-account token card (BOS-2285): an owner to-do (type owner_todo, steps, ownerMustDo, no raising agent), once per company" },
  "src/services/ci-token-pause.ts": { counts: { todo: 1 }, why: "the GitHub-CI-paused card (BOS-4238): an owner to-do (type owner_todo, steps, ownerMustDo, no raising agent), once per refusal episode; never phone-approved" },
  "src/services/decisions.ts": {
    counts: { insert: 17, question: 11, todo: 2 },
    why: "owner-to-do held back (BOS-2336: kind question, tier ceo, ladder topRung ceo, no raising agent, one \"Got it\" option, closes when the owner's card goes out), owner hand-back (kind question, tier ceo, no raising agent: a CEO card, closes with ticket or reply), merge-stuck (check_stuck, no agent), owner to-do (owner_todo, ownerMustDo), owner setup (type owner_setup, ticketId, no agent, one option), owner setup fix (DR-052: tier ceo, no agent, one option), lesson_replace x2 (tier ceo), permission/plan rows (kind permission/approval), raise() (eligible case), skill (kind skill), milestone_date (BOS-3745: kind approval, tier owner, two real choices Approve / Keep the old date, dedupe key per milestone, no approveSummary, so a lock-screen tap cannot move a date), skill_removal (BOS-3819: kind approval, tier owner, no approveSummary: removing skills for good is pressed on the card, never from the phone), CEO reissue (advice), undelivered permission (no agent)",
  },
  "src/services/deploy-wait.ts": { counts: { insert: 1 }, why: "kind approval: deploy_wait (the 30-minute card: keep waiting, update now, cancel; no raising agent, no approveSummary)" },
  "src/services/deploys.ts": { counts: { insert: 1 }, why: "kind approval: deploy" },
  "src/services/disk.ts": { counts: { insert: 6, question: 6 }, why: "no raising agent, one option (disk cap card, low host disk card, BOS-2182; OpenCode DB over-cap and consecutive prune-failure cards, BOS-4049; the combined total-over card BOS-4776; and the scratch-total disk card, BOS-4051); none stores an approveSummary, so none can be phone-approved" },
  "src/services/data-health.ts": { counts: { insert: 1, question: 1 }, why: "the daily server-health warning (BOS-2380): kind question, tier owner, no raising agent, one option" },
  "src/services/engagements.ts": { counts: { insert: 1, raise: 1 }, why: "kind engagement; cards.raise is engagement-cards.ts's own raise (below), handed to the scheduler as the card in place of the CEO's wake" },
  "src/services/engagement-cards.ts": { counts: { insert: 1, question: 1 }, why: "type engagement_step (BOS-3538): the owner's card for a request from another company, set to \"Straight to me\" (tier owner, no raising agent, no approveSummary, owner-only answer: Approve starts paid work, so it is pressed on the card, never from the phone)" },
  "src/services/feature-portal.ts": { counts: { insert: 1, question: 1 }, why: "type feature_portal_hold (BOS-1358): no raising agent, one card per held-off feature, owner-only answer (Keep off the portal / Publish)" },
  "src/services/fence-default.ts": { counts: { insert: 3, question: 3 }, why: "types fence_default (BOS-940), fence_unavailable (BOS-373) and guard_unavailable (BOS-938): no raising agent, owner-only answer" },
  "src/services/goal-check.ts": { counts: { insert: 1 }, why: "kind approval: goal_check" },
  "src/services/loop-guards.ts": { counts: { insert: 3, question: 2 }, why: "no raising agent, one option (repeated-failure and account-outage notices)" },
  "src/services/maintenance.ts": { counts: { insert: 1 }, why: "kind approval: maintenance" },
  "src/services/policy-rules.ts": { counts: { insert: 1, question: 1 }, why: "type rule_proposal" },
  "src/services/retro.ts": { counts: { insert: 3, question: 1 }, why: "type lesson (and approvals: workflow_change, workflow_check)" },
  "src/services/review-rounds.ts": { counts: { insert: 1, question: 1 }, why: "lesson (tier ceo; submit, moved from review.ts, BOS-1904)" },
  "src/services/review-common.ts": { counts: { insert: 1, question: 1 }, why: "check_stuck (no agent; raiseCheckStuck, moved from review.ts, BOS-1901)" },
  "src/services/review-ctx.ts": { counts: { insert: 1, question: 1 }, why: "carried (type carried, ticketId, blocker, one option; refuseCarried, moved from review.ts, BOS-1901)" },
  "src/services/setup-readback.ts": { counts: { insert: 2, question: 2 }, why: "BOS-4235: the setup card raised again when a read-back still shows the old state (type owner_setup, kind question, no raising agent, no approveSummary, owner-only answer); the CEO's card when the read-back gives up (tier ceo, kind question, no raising agent, no approveSummary)" },
  "src/services/signoff.ts": { counts: { insert: 1 }, why: "kind approval: risk_review (moved here from review.ts)" },
  "src/services/runners.ts": { counts: { insert: 1 }, why: "kind budget" },
  "src/services/scheduler.ts": { counts: { insert: 4, question: 1 }, why: "kind budget: budget_limit, project_cap, ticket_cap; unblocked-but-unassigned notice (no raising agent, one option)" },
  "src/services/self-deploy.ts": { counts: { insert: 1, todo: 4 }, why: "kind approval: self_deploy; the changed database/proxy settings card (BOS-487), the deployer-script-behind card (BOS-990), the finish-the-update card for a checkout ahead of the server (BOS-3039) and the watch-alert-channel card when no outside alert channel is configured (BOS-4025) are owner to-dos (type owner_todo, steps, ownerMustDo)" },
   "src/services/sweeps.ts": { counts: { insert: 2, question: 1 }, why: "stale_blocker kind (tier ceo); released-unblocked catch-up notice (tier ceo, no raising agent). The gave-up and CEO-plan deadline-passed cards now go through the alert ladder (BOS-1015: tier ceo, ladder key)" },
   "src/services/token-expiry.ts": { counts: { raise: 1 }, why: "type token_expiry (BOS-2825): a reminder a week before a saved token ends, with the two steps to replace it; no raising agent, no approveSummary" },
   "src/services/work-kind-settings.ts": { counts: { insert: 1, question: 1 }, why: "raiseStraightCard (BOS-5039): owner alert card raised when Update and host alerts or Security alerts is set to \"Straight to me\" (tier owner, no raising agent, one \"Got it\" option, no approveSummary)" },
};
const PATTERNS: Record<string, RegExp> = { insert: /insert\(decisions\w*\)/g, question: /kind: "question"/g, raise: /\.raise\(/g, todo: /raiseOwnerTodo\(/g };

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? sources(join(dir, e.name)) : e.name.endsWith(".ts") ? [join(dir, e.name)] : []));
}

describe("rule 1: the writers guard", () => {
  it("fails when a decision writer is added or removed without being classified", () => {
    const found: Record<string, Record<string, number>> = {};
    for (const f of sources("src")) {
      const text = readFileSync(f, "utf8");
      const counts: Record<string, number> = {};
      for (const [k, p] of Object.entries(PATTERNS)) {
        const n = text.match(p)?.length ?? 0;
        if (n) counts[k] = n;
      }
      if (Object.keys(counts).length) found[f.replace(/\\/g, "/")] = counts;
    }
    const listed = Object.fromEntries(Object.entries(WRITERS).map(([f, w]) => [f, w.counts]));
    // BOS-3360: name the files that differ and what to do, so a check failure says it without reading the diff.
    const differ = [...new Set([...Object.keys(found), ...Object.keys(listed)])]
      .filter((f) => JSON.stringify(found[f] ?? {}) !== JSON.stringify(listed[f] ?? {}))
      .map((f) => `${f} (found ${JSON.stringify(found[f] ?? {})}, listed ${JSON.stringify(listed[f] ?? {})})`);
    expect(found, `A decision-card writer was added or removed in ${differ.join("; ")}. Update that file's counts in WRITERS in apps/server/test/phone-approve-writers.test.ts and add to its "why" the new writer and why it can't be phone-approved (no raising agent, no approveSummary, ...).`).toEqual(listed);
  });

  it("only raise() ever stores an approveSummary", () => {
    const holders = sources("src").filter((f) => readFileSync(f, "utf8").includes("approveSummary")).map((f) => f.replace(/\\/g, "/")).sort();
    expect(holders).toEqual(["src/mcp.ts", "src/services/decisions.ts", "src/services/phone-approve.ts"]);
    const text = readFileSync("src/services/decisions.ts", "utf8");
    const start = text.indexOf("    async raise(input:");
    const end = text.indexOf("\n    },\n", start);
    const outside = (text.slice(0, start) + text.slice(end)).match(/approveSummary/g) ?? [];
    // The only mention outside raise() is the context type's field.
    expect(outside).toHaveLength(1);
  });
});
