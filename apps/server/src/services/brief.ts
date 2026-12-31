// The brief an agent gets at every wake (R84): built by code from live tables, no model call.
// Every section is capped, and says how many more there are.
import { and, asc, desc, eq, gt, inArray, isNull, lt, ne, notInArray, or, sql } from "drizzle-orm";
import { DEVICE_UNITS, featureHorizon, isRenderableProfile, recommendedAnswerText, recommendedWhyLine, runLabel, staleNoteWhy, stateWords, tallestReading, untrusted } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { getHold } from "./maintenance.js";
import { ceoPlanText } from "./ceo-plan.js";
import { heldReadyTickets } from "./agent-wip.js";
import { ticketBlockerFinished } from "./ticket-links.js";
import { blockedSplit } from "./go-live-note.js";
import { ticketsOfMilestones } from "./milestone-tickets.js";
import { activity, agents, decisions, deviceProfiles, engagements, features, milestones, objectives, paAnswers, runs, settings, ticketDependencies, tickets } from "../db/schema.js";
import { runOriginQuery } from "./runs.js";
import { MERGE_LINE_KIND } from "./merge-line.js";
import { CHECK_REUSED_KIND } from "./check-request.js";
import { PUSH_COVERAGE_BYPASSED_KIND, PUSH_HELD_KIND } from "./push-coverage.js";
import { UNDELIVERED_MESSAGE_KIND } from "./undelivered-messages.js";
import { ownerSetupFacts, ownerSetupLines, workerSetupLines } from "./owner-record.js";
import { getStandingRules, standingRulesSection } from "./standing-rules.js";

const MORE = (n: number) => `- +${n} more: use whats_new or tickets`;
const one = (s: string, n = 160) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
};
/** BOS-5038: what changed about an open card's ticket since the card was raised, else nothing. The whole brief is wrapped as untrusted. */
const staleTail = (d: { staleReason: string | null }) => (d.staleReason ? ` (may be out of date: ${one(d.staleReason, 200)})` : "");
/** BOS-3849: "; Why: …" after a card's recommended answer when it saved a reason (at most 160 characters), else nothing. */
const whyTail = (d: { options: unknown; recommendedOption: string; recommendedWhy: string | null; context?: unknown }) => {
  const line = recommendedWhyLine({ options: Array.isArray(d.options) ? (d.options as string[]) : [], recommendedOption: d.recommendedOption, recommendedWhy: d.recommendedWhy, context: d.context });
  return line ? `; ${line}` : "";
};
const capped = (lines: string[], max: number) => (lines.length > max ? [...lines.slice(0, max), MORE(lines.length - max)] : lines);
const section = (title: string, lines: string[]) => (lines.length ? ["", `## ${title}`, ...lines] : []);

type BriefInput = {
  companyId: string;
  agentId: string | null;
  role: string;
  /** The agent's cursor (R83); null means the last day. */
  since: Date | null;
  now: Date;
  /** For the owner's page: no untrusted framing. */
  plain?: boolean;
};

/**
 * BOS-4386: the merge line's banner text for a company, as the owner reads it on Decisions (null when the line shows no banner).
 * The CEO's brief carries it so the CEO never tells the owner merges are fine while the banner says they are stuck.
 */
export type MergeLineBanner = (companyId: string) => Promise<string | null>;
// shortcut: one source per server process, set once by app.ts at start-up; lost on restart, harmless because start-up registers it again.
let mergeLineBanner: MergeLineBanner | null = null;
export function setMergeLineBanner(fn: MergeLineBanner | null): void {
  mergeLineBanner = fn;
}

export async function buildBrief(db: Db, { companyId, agentId, role, since, now, plain }: BriefInput): Promise<string> {
  const age = (d: Date) => {
    const m = Math.max(0, Math.round((now.getTime() - d.getTime()) / 60_000));
    return m < 60 ? `${m}m` : m < 48 * 60 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`;
  };
  const noteOf = (t: { stateNote: string | null; stateNoteAt: Date | null; stateNoteStaleAt?: Date | null; stateNoteStaleReason?: string | null }) => {
    if (!t.stateNote || !t.stateNoteAt) return "";
    const stale = t.stateNoteStaleAt != null && t.stateNoteStaleAt > t.stateNoteAt;
    // Say what the owner did, not a general warning (BOS-1192).
    return ` Note (${age(t.stateNoteAt)} ago): ${one(t.stateNote, 100)}${stale ? ` (${staleNoteWhy(t.stateNoteStaleReason, age(t.stateNoteStaleAt!))})` : ""}`;
  };
  /** The owner's recorded screens (BOS-641): a layout ticket that names one is checked at its
   * measured figures, in a rendering test, not by reading the CSS. Just the facts, one line each.
   * Skipped when the agent has no open ticket, since only a ticket can be a layout ticket. */
  const deviceLines = async (hasTicket: boolean) => {
    if (!hasTicket) return [];
    const rows = await db.select().from(deviceProfiles).orderBy(desc(deviceProfiles.reportedAt));
    // The owner's phone type (BOS-1484), once an ntfy server is set up: so nobody guesses Android or iPhone.
    const [notif] = await db.select().from(settings).where(eq(settings.key, "notifications"));
    const nv = notif?.value as { ntfy?: unknown; phoneType?: string | null } | undefined;
    const phoneLine = nv?.ntfy ? [`- Owner's phone for ntfy pushes: ${nv.phoneType === "android" ? "Android" : nv.phoneType === "iphone" ? "iPhone" : nv.phoneType === "both" ? "both Android and iPhone" : "phone type unknown: ask the owner"}`] : [];
    return [...phoneLine, ...rows
      .map((r) => ({ label: r.label, browser: r.browser, readings: r.readings }))
      .filter((p) => isRenderableProfile(p) && p.readings.every((x) => DEVICE_UNITS.every((k) => typeof x.units?.[k] === "number")))
      .map((p) => {
        const t = tallestReading(p);
        return `- ${one(p.label, 40)} (${one(p.browser, 20)}): ${t.width}×${t.height} CSS px, ratio ${t.pixelRatio}, ${t.coarsePointer ? "touch" : "mouse"}, ${t.displayMode}; 100vh ${t.units.vh}, 100dvh ${t.units.dvh}, 100svh ${t.units.svh}, 100lvh ${t.units.lvh}, visual ${t.units.visual} px`;
      })];
  };

  const from = since ?? new Date(now.getTime() - 24 * 3_600_000);
  // BOS-4289: undelivered nudges / chain-cut wakes addressed to this agent (or chain-cut wakes they sent)
  // always appear in Changes even if the ticket isn't in their open list or has no ticket.
  const undeliveredToMe = agentId
    ? sql`${activity.kind} = ${UNDELIVERED_MESSAGE_KIND} and ${activity.detail}->>'toAgentId' = ${agentId}`
    : undefined;
  const undeliveredForMe = agentId
    ? sql`${activity.kind} = ${UNDELIVERED_MESSAGE_KIND} and (${activity.detail}->>'toAgentId' = ${agentId} or (${activity.detail}->>'fromAgentId' = ${agentId} and ${activity.detail}->>'dropKind' = 'chain_guard'))`
    : undefined;
  const notMe = agentId
    ? undeliveredForMe
      ? or(sql`${activity.agentId} is distinct from ${agentId}`, undeliveredForMe)
      : sql`${activity.agentId} is distinct from ${agentId}`
    : undefined;

  const actorOf = (c: { agent: string | null; fromCompanyName?: string | null; kind: string }) =>
    c.agent ?? (c.fromCompanyName ? `company ${c.fromCompanyName}` : c.kind === PUSH_HELD_KIND || c.kind === PUSH_COVERAGE_BYPASSED_KIND ? "Boss Man" : "owner");
  const changeLine = (c: { at: Date; agent: string | null; fromCompanyName?: string | null; kind: string; summary: string; title: string | null }) =>
    `- ${age(c.at)} ${actorOf(c)}${c.title ? `, "${one(c.title, 40)}"` : ""}: ${one(c.summary, c.kind === UNDELIVERED_MESSAGE_KIND ? 220 : 100)}`;
  // BOS-4266: held-push and coverage-bypass rows are for the CEO's brief (and held rows carry owner-chat headlines), so keep them out of non-CEO briefs.
  const excludedKinds = role === "ceo" ? [MERGE_LINE_KIND, CHECK_REUSED_KIND] : [MERGE_LINE_KIND, CHECK_REUSED_KIND, PUSH_HELD_KIND, PUSH_COVERAGE_BYPASSED_KIND];
  const changes = async (relevant: string[] | null) => {
    if (relevant && !relevant.length && !undeliveredForMe) return [];
    const scope = relevant === null ? undefined : relevant.length ? (undeliveredForMe ? or(inArray(activity.ticketId, relevant), undeliveredForMe) : inArray(activity.ticketId, relevant)) : undeliveredForMe;
    // BOS-4289: an agent that has never run (since null) can still have an old message held by a guard.
    // Lift the 24-hour limit for undelivered messages addressed to that agent; ordinary changes keep it.
    const timeScope = !since && undeliveredToMe ? or(gt(activity.at, from), undeliveredToMe) : gt(activity.at, from);
    const rows = await db
      .select({
        at: activity.at,
        agent: agents.name,
        kind: activity.kind,
        toAgentId: sql<string | null>`${activity.detail}->>'toAgentId'`,
        fromCompanyName: sql<string | null>`${activity.detail}->>'fromCompanyName'`,
        summary: activity.summary,
        title: tickets.title,
      })
      .from(activity)
      .leftJoin(agents, eq(agents.id, activity.agentId))
      .leftJoin(tickets, eq(tickets.id, activity.ticketId))
      // The merge-line timeline (BOS-769) is a record for measuring jams, not news: the "state" rows already say it moved.
      .where(and(eq(activity.companyId, companyId), timeScope, notInArray(activity.kind, excludedKinds), notMe, scope))
      .orderBy(desc(activity.at));
    if (!agentId) return rows;
    // Prioritise undelivered messages addressed to this agent ahead of the Changes cap so busy activity cannot hide them.
    const forMe = (r: (typeof rows)[number]) => r.kind === UNDELIVERED_MESSAGE_KIND && r.toAgentId === agentId;
    return [...rows.filter(forMe), ...rows.filter((r) => !forMe(r))];
  };

  /** Other agents' live runs that aren't owner chat: what each is doing, in the same words the dashboard uses (BOS-118). */
  const flightLines = async () => {
    const rows = await db
      .select({ agent: agents.name, ticket: tickets.title, state: tickets.systemState, linked: sql<boolean>`(${tickets.assigneeAgentId} = ${runs.agentId} or exists (select 1 from "review_requests" rr where rr."ticket_id" = ${runs.ticketId} and rr."reviewer_agent_id" = ${runs.agentId} and rr."status" = 'pending') or exists (select 1 from "decisions" d where d."status" = 'open' and d."raised_by_agent_id" = ${runs.agentId} and d."context"->>'ticketId' = ${runs.ticketId}::text))`, ref: sql<string | null>`(select case when t."number" is null then null else coalesce(nullif(c."ticket_prefix", ''), 'T') || '-' || t."number"::text end from "tickets" t left join "companies" c on c."id" = t."company_id" where t."id" = "runs"."ticket_id")`, ...runOriginQuery("runs") })
      .from(runs)
      .innerJoin(agents, eq(agents.id, runs.agentId))
      .leftJoin(tickets, eq(tickets.id, runs.ticketId))
      .where(and(eq(runs.companyId, companyId), isNull(runs.endedAt), sql`${runs.purpose} is distinct from 'chat'`, agentId ? ne(runs.agentId, agentId) : undefined))
      .orderBy(asc(runs.startedAt));
    return rows.map((r) => {
      // A run on a ticket the agent neither owns, reviews nor raised a card about stays listed, but marked (BOS-2657).
      if (r.ticket) return `- ${r.agent}: "${one(r.ticket, 40)}" (${r.state})${r.linked ? "" : ` (not assigned: woken by ${one(runLabel(r).text, 30)})`}`;
      return `- ${r.agent}: ${one(runLabel(r).text, 160)}`;
    });
  };

  let body: string[];
  if (role === "ceo") {
    const counts = await db.select({ state: tickets.systemState, n: sql<number>`count(*)::int` }).from(tickets).where(eq(tickets.companyId, companyId)).groupBy(tickets.systemState);
    const n = (s: string) => counts.find((c) => c.state === s)?.n ?? 0;
    const blockedNow = await blockedSplit(db, companyId);
    const needs = await db
      .select({ t: tickets, who: agents.name })
      .from(tickets)
      .leftJoin(agents, eq(agents.id, tickets.assigneeAgentId))
      .where(
        and(
          eq(tickets.companyId, companyId),
          // watching: no (DR-080): the CEO's "needs" list; Boss Man starts and ends a watch by itself.
          or(inArray(tickets.systemState, ["review", "blocked"]), and(inArray(tickets.systemState, ["ready", "in_progress"]), lt(tickets.lastActivityAt, new Date(now.getTime() - 24 * 3_600_000)))),
        ),
      )
      .orderBy(asc(tickets.lastActivityAt));
    const open = await db.select().from(decisions).where(and(eq(decisions.companyId, companyId), eq(decisions.tier, "ceo"), eq(decisions.status, "open"))).orderBy(asc(decisions.createdAt));
    const needLines = [
      ...open.map((d) => `- Decision: "${one(d.question, 120)}" (recommended: ${one(recommendedAnswerText(d.recommendedOption), 80)}${whyTail(d)})${staleTail(d)}`),
      ...needs
        .sort((a, b) => Number(b.t.systemState === "review") - Number(a.t.systemState === "review"))
        .map(({ t, who }) => `- ${t.systemState === "review" ? stateWords("review") : t.systemState === "blocked" ? stateWords("blocked") : `Silent ${age(t.lastActivityAt)}`}: "${one(t.title, 60)}" (${who ?? "unassigned"}).${noteOf(t)}`),
    ];
    const done = await db.select().from(tickets).where(and(eq(tickets.companyId, companyId), eq(tickets.systemState, "done"))).orderBy(desc(tickets.lastActivityAt)).limit(10);
    const unassigned = await db.select().from(tickets).where(and(eq(tickets.companyId, companyId), eq(tickets.systemState, "ready"), isNull(tickets.assigneeAgentId), eq(tickets.assignedToOwner, false))).orderBy(asc(tickets.createdAt));
    // BOS-4385: unassigned Backlog tickets for Now work (a feature in Now, or the nearest open milestone) so they don't sit unseen.
    const activeObjectives = await db.select({ id: objectives.id }).from(objectives).where(and(eq(objectives.companyId, companyId), eq(objectives.status, "active")));
    const roadmapMilestones = activeObjectives.length
      ? await db
          .select()
          .from(milestones)
          .where(inArray(milestones.objectiveId, activeObjectives.map((o) => o.id)))
          .orderBy(sql`${milestones.targetDate} asc nulls last`, asc(milestones.title))
      : [];
    const msTickets = await ticketsOfMilestones(db, roadmapMilestones.map((m) => m.id));
    const msDone = new Map<string, { total: number; done: number }>();
    for (const t of msTickets) {
      const c = msDone.get(t.milestoneId) ?? { total: 0, done: 0 };
      c.total++;
      if (t.state === "done") c.done++;
      msDone.set(t.milestoneId, c);
    }
    const nearestMilestoneId = roadmapMilestones.find((m) => {
      const c = msDone.get(m.id);
      return !(c && c.total > 0 && c.done === c.total);
    })?.id ?? null;
    const backlog = await db
      .select({ id: tickets.id, title: tickets.title, milestoneId: tickets.milestoneId, featureStatus: features.status, featureHorizon: features.horizon, featureMilestoneId: features.milestoneId })
      .from(tickets)
      .leftJoin(features, eq(features.id, tickets.featureId))
      .where(and(eq(tickets.companyId, companyId), eq(tickets.systemState, "backlog"), isNull(tickets.assigneeAgentId), eq(tickets.assignedToOwner, false)))
      .orderBy(asc(tickets.createdAt));
    const nowBacklog = backlog.filter((t) => (t.featureStatus != null && t.featureStatus !== "declined" && featureHorizon({ status: t.featureStatus, horizon: t.featureHorizon }) === "now") || (nearestMilestoneId != null && (t.milestoneId ?? t.featureMilestoneId) === nearestMilestoneId));
    // Sign-off cards whose owner sees a real conflict with another branch in the merge queue (BOS-1411, BOS-4662): the
    // same line the owner reads, so the CEO can order the two tickets. A warning only; nothing is linked.
    const conflictCards = await db
      .select({ question: decisions.question, context: decisions.context })
      .from(decisions)
      .where(and(eq(decisions.companyId, companyId), eq(decisions.status, "open"), sql`${decisions.context}->>'type' = 'risk_review'`, sql`${decisions.context}->>'conflictsBecause' is not null`));
    const conflictLines = conflictCards.map((x) => {
      const c = x.context as { ticketId?: string; conflictsBecause?: string };
      const t = needs.find((n) => n.t.id === c.ticketId)?.t;
      return `- ${t ? `"${one(t.title, 60)}" (${t.id})` : c.ticketId}: ${c.conflictsBecause ?? ""}`;
    });
    const recent = await changes(null);
    // A sample of what the PA told the owner, for the CEO to mark right or wrong (R87).
    const audit = await db.select().from(paAnswers).where(and(eq(paAnswers.companyId, companyId), eq(paAnswers.sampled, true), isNull(paAnswers.verdict))).orderBy(asc(paAnswers.createdAt));
    const hold = await getHold(db);
    // Ready work the company limit is refusing, so agents sitting idle are not a mystery (BOS-1479).
    const heldReady = await heldReadyTickets(db, companyId);
    const companyRefused = heldReady.filter((h) => h.scope === "company").length;
    const queueHeld = heldReady.filter((h) => h.scope === "queue");
    const inHandHeld = heldReady.filter((h) => h.scope === "in_hand").length;
    const queueWhy = queueHeld[0] ? queueHeld[0].ticket.stateNote?.replace(/\. It starts by itself.*$/, "") : null;
    const banner = role === "ceo" && mergeLineBanner ? await mergeLineBanner(companyId).catch(() => null) : null;
    body = [
      ...(hold ? [`UPDATE PENDING: Boss Man is waiting for runs to finish so it can update the runners (${hold.reason}, since ${hold.since.slice(0, 16).replace("T", " ")} UTC). No new run starts anywhere until it is done: do not delegate new work or open new tickets for now, finish what is in flight, and leave the rest for after.`, ""] : []),
      // BOS-1636: "blocked" counts real blocks only; merged work waiting for its live check is shown apart.
      // DR-080: "watching" is its own stored state (merged work on its after-merge checks), shown like the others.
      `Tickets: ${["backlog", "ready", "in_progress", "blocked", "watching", "review", "done"].map((s) => `${s} ${s === "blocked" ? blockedNow.blocked : n(s)}`).join(", ")}${blockedNow.liveCheck ? `, merged and waiting for a live check ${blockedNow.liveCheck} (not stuck)` : ""}.`,
      ...(banner ? [`Merge queue, the banner the owner sees (say nothing about merges that this contradicts): ${banner}`] : []),
      ...(companyRefused ? [`At company limit: ${companyRefused} Ready ticket${companyRefused === 1 ? "" : "s"} refused. Agents may sit idle until one in-progress ticket finishes or the owner raises the limit in Settings.`] : []),
      ...(inHandHeld ? [`Work in hand at its limit: ${inHandHeld} Ready ticket${inHandHeld === 1 ? "" : "s"} wait${inHandHeld === 1 ? "s" : ""} to start. New starts resume by themselves when enough started work is merged, done or cancelled: get that work finished first.`] : []),
      ...(queueHeld.length ? [`New starts held: ${queueHeld.length} Ready ticket${queueHeld.length === 1 ? "" : "s"} wait${queueHeld.length === 1 ? "s" : ""} while the check queue or the owner's list is long${queueWhy ? ` (${queueWhy.replace(/^Held: /, "")})` : ""}. Finish and merge work in flight; new starts resume by themselves when it is shorter.`] : []),
      ...section("Owner's setup (from the record: say nothing about it that this contradicts)", [...ownerSetupLines(await ownerSetupFacts(db, companyId)), ...(await workerSetupLines(db, companyId).catch(() => []))]),
      ...section("Needs you", capped(needLines, 8)),
      ...section("Merge-queue conflicts (warnings, nothing linked)", capped(conflictLines, 6)),
      ...section("PA answers to check", capped(audit.map((a) => `- ${a.id}: asked "${one(a.question, 100)}"; the PA said "${one(a.reply ?? "", 200)}" citing ${(a.cites as Array<{ kind: string; id: string }>).map((c) => `${c.kind} ${c.id}`).join(", ")}. Mark it with pa_verdict.`), 3)),
      ...section("In flight", capped(await flightLines(), 8)),
      ...section("Last done", [...done.map((t) => `- "${one(t.title, 60)}" (${t.outcome ?? "done"}, ${age(t.lastActivityAt)} ago).${noteOf(t)}`), ...(n("done") > done.length ? [MORE(n("done") - done.length)] : [])]),
      ...section("Ready but unassigned", capped(unassigned.map((t) => `- "${one(t.title, 60)}" (${t.id})`), 5)),
      ...section("Unassigned Backlog for Now work", capped(nowBacklog.map((t) => `- "${one(t.title, 60)}" (${t.id})`), 10)),
      ...section("Changes since the last brief", capped(recent.map(changeLine), 25)),
    ];
  } else {
    const mine = agentId ? await db.select().from(tickets).where(and(eq(tickets.companyId, companyId), eq(tickets.assigneeAgentId, agentId), ne(tickets.systemState, "done"))).orderBy(desc(tickets.lastActivityAt)) : [];
    const ids = mine.map((t) => t.id);
    const deps = ids.length
      ? await db
          .select({ blocked: ticketDependencies.blockedTicketId, blocker: ticketDependencies.blockerTicketId, ticket: tickets.title, ticketState: tickets.systemState, mergeCommit: tickets.mergeCommit, checks: tickets.checksTicketId, until: ticketDependencies.until, eng:engagements.title, engStatus: engagements.status, dec: decisions.question, decId: decisions.id, decStatus: decisions.status })
          .from(ticketDependencies)
          .leftJoin(tickets, eq(tickets.id, ticketDependencies.blockerTicketId))
          .leftJoin(engagements, eq(engagements.id, ticketDependencies.blockerEngagementId))
          .leftJoin(decisions, eq(decisions.id, ticketDependencies.blockerDecisionId))
          .where(or(inArray(ticketDependencies.blockedTicketId, ids), inArray(ticketDependencies.blockerTicketId, ids)))
      : [];
    const waitsOn = (id: string) =>
      deps
        // A build is not blocked by its own check (BOS-4632, notOwnCheck).
        .filter((d) => d.blocked === id && d.checks !== id)
        .flatMap((d) => (d.blocker ? (!ticketBlockerFinished(d) ? [`"${one(d.ticket ?? "", 60)}"`] : []) : d.eng ? (d.engStatus !== "signed_off" ? [`engagement "${one(d.eng, 60)}"`] : []) : d.decStatus === "open" ? [`decision "${one(d.dec ?? "", 60)}"`] : []));
    const myLines = mine.map((t) => {
      const w = waitsOn(t.id);
      const plan = ceoPlanText(t, now, 200);
      return `- "${one(t.title, 60)}" (${t.id}), ${t.systemState}, v${t.version}${w.length ? `, blocked by ${w.join(", ")}` : ""}.${noteOf(t)}${plan ? ` ${plan}` : ""}`;
    });
    const decIds = deps.flatMap((d) => (d.decId && d.blocked && ids.includes(d.blocked) ? [d.decId] : []));
    const asked = agentId
      ? await db
          .select()
          .from(decisions)
          .where(and(eq(decisions.companyId, companyId), eq(decisions.status, "open"), or(eq(decisions.raisedByAgentId, agentId), decIds.length ? inArray(decisions.id, decIds) : undefined)))
          .orderBy(asc(decisions.createdAt))
      : [];
    // My tickets, what they wait on and what waits on them; a decision counts through the ticket it blocks.
    const relevant = [...new Set([...ids, ...deps.flatMap((d) => [d.blocked, d.blocker])])].filter((x): x is string => !!x);
    body = [
      ...section("My open tickets", capped(myLines, 5)),
      ...section("Your devices (layout tickets: check at these, not a guessed size)", capped(await deviceLines(mine.length > 0), 4)),
      ...section("Open decisions on my tickets", capped(asked.map((d) => `- "${one(d.question, 120)}" (recommended: ${one(recommendedAnswerText(d.recommendedOption), 80)}${whyTail(d)})${staleTail(d)}`), 3)),
      ...section("Changed since my last run", capped((await changes(relevant)).map(changeLine), 10)),
      ...section("In flight elsewhere", capped(await flightLines(), 8)),
    ];
  }
  const head = `Company brief as of ${now.toISOString().slice(0, 16).replace("T", " ")} UTC. This supersedes any earlier brief in this conversation.`;
  const rules = standingRulesSection(await getStandingRules(db, companyId));
  const text = [...rules, ...(body.length ? body : ["", "Nothing open and nothing changed."])].join("\n").trim();
  return `${head}\n\n${plain ? text : untrusted("brief: notes written by agents and the owner", text)}`;
}
