// Engagements (R23–R26): the only way one company asks another for work, and the only
// channel between them. Request → (counter) → agree → owner approval if the provider
// requires it → work on the provider's own tickets → deliver → sign-off or revision.
// The requester sees the status and the thread, never the provider's tickets.
import { and, asc, desc, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import { olderThan, pageLimit, type Page } from "./list-page.js";
import { cleanRecommendedWhy, findCredential, formatDate, ticketRef, untrusted, UNTRUSTED_NOTE, usdToMicros } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { closeCardBySystem } from "./card-validity.js";
import { NO_RECOMMENDATION } from "./decisions.js";
import { agents, companies, costEvents, decisions, engagementMessages, engagements, projects, runs, ticketDependencies, tickets } from "../db/schema.js";
import { engagementCards, STEP_ACCEPT_CHANGES, STEP_APPROVE, STEP_GOT_IT, STEP_REJECT, STEP_SIGN_OFF, STEP_WITHDRAW, theyWrote, titled, type EngagementStepContext } from "./engagement-cards.js";

export class EngagementError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export type Actor = { companyId: string; agentId: string | null; runId?: string | null };

export type Terms = { scope?: string; deliverables?: string; acceptanceCriteria?: string[]; budgetCapUsd?: number };

export type EngagementAction =
  | { action: "accept" }
  | { action: "reject"; message?: string }
  | ({ action: "counter"; message: string } & Terms)
  | { action: "accept_counter" }
  | { action: "withdraw"; message?: string }
  | { action: "message"; message: string }
  | { action: "deliver"; summary: string; refs?: string[] }
  | { action: "sign_off"; message?: string }
  | { action: "request_revision"; message: string }
  /** BOS-4301: an agreed later date; the idle-engagement sweep stays quiet on it until then. Either side may set it. */
  | { action: "quiet"; quietUntil: string; message?: string };

type Engagement = typeof engagements.$inferSelect;
type WakeHook = (input: { agentId: string; reason: string; note: string; priority?: number; causedByRunId?: string | null; ownerCard?: () => Promise<boolean> }) => Promise<unknown>;
/** What the owner's card says when a step comes straight to them (BOS-3538); `act`: it leaves something to do. */
type OwnerText = { said: string; act: boolean; aside?: boolean };

const OPEN: Engagement["status"][] = ["requested", "countered", "accepted", "in_progress", "delivered"];

/** Every status an engagement can be open in (BOS-4301), shared with the idle-engagement sweep so both agree. */
export const OPEN_ENGAGEMENT: Engagement["status"][] = OPEN;

/** Whose move it is in each open state (BOS-2427); a state not listed counts as "other". BOS-4301: the idle-engagement sweep reads it too. */
export const WAITING_ON: Partial<Record<Engagement["status"], "requester" | "provider">> = {
  requested: "provider",
  accepted: "provider",
  in_progress: "provider",
  countered: "requester",
  delivered: "requester",
};

/** Who may take each action, and from which statuses. */
const RULES: Record<EngagementAction["action"], { side: "requester" | "provider" | "either"; from: Engagement["status"][] }> = {
  accept: { side: "provider", from: ["requested"] },
  reject: { side: "provider", from: ["requested", "countered"] },
  counter: { side: "provider", from: ["requested"] },
  accept_counter: { side: "requester", from: ["countered"] },
  withdraw: { side: "requester", from: ["requested", "countered", "accepted", "in_progress"] },
  message: { side: "either", from: OPEN },
  deliver: { side: "provider", from: ["accepted", "in_progress"] },
  sign_off: { side: "requester", from: ["delivered"] },
  request_revision: { side: "requester", from: ["delivered"] },
  quiet: { side: "either", from: OPEN },
};

/** Refuses text that looks like it carries a credential (R24). */
function guard(...texts: Array<string | undefined | null>) {
  for (const t of texts) {
    const what = t ? findCredential(t) : null;
    if (what) throw new EngagementError(422, `That looks like it contains ${what}. Engagements never carry credentials: ask the owner to grant the secret to the other company instead.`);
  }
}

const THREAD_SHOWN = 20;

/** BOS-4301: an agreed later date can be at most this far ahead. */
const QUIET_MAX_MS = 30 * 86_400_000;

export function engagementsService(db: Db, deps: { release: (ticketId: string) => Promise<unknown>; now?: () => Date }) {
  const now = deps.now ?? (() => new Date());
  let wake: WakeHook | null = null;
  const cards = engagementCards(db, { release: deps.release, now });

  async function load(id: string) {
    const [e] = await db.select().from(engagements).where(eq(engagements.id, id));
    if (!e) throw new EngagementError(404, "No such engagement.");
    return e;
  }

  /** The provider's tickets doing this engagement's work, oldest first, each with what its runs have cost so far. */
  async function workTickets(e: Engagement) {
    const rows = await db
      .select({ id: tickets.id, number: tickets.number, title: tickets.title, state: tickets.systemState, assignee: agents.name })
      .from(tickets)
      .leftJoin(agents, eq(agents.id, tickets.assigneeAgentId))
      .where(and(eq(tickets.engagementId, e.id), eq(tickets.companyId, e.providerCompanyId)))
      .orderBy(asc(tickets.number), asc(tickets.id));
    if (rows.length === 0) return [];
    const [prefix] = await db.select({ p: companies.ticketPrefix }).from(companies).where(eq(companies.id, e.providerCompanyId));
    const spend = await db
      .select({ ticketId: runs.ticketId, micros: sql<string>`coalesce(sum(${costEvents.costMicros}), 0)` })
      .from(costEvents)
      .innerJoin(runs, eq(runs.id, costEvents.runId))
      .where(inArray(runs.ticketId, rows.map((r) => r.id)))
      .groupBy(runs.ticketId);
    const spent = new Map(spend.map((s) => [s.ticketId, Number(s.micros) / 1e6]));
    return rows.map((r) => ({ id: r.id, ref: ticketRef(prefix?.p, r.number), title: r.title, state: r.state, assignee: r.assignee ?? null, spentUsd: spent.get(r.id) ?? 0 }));
  }

  async function companyName(id: string) {
    const [c] = await db.select({ name: companies.name }).from(companies).where(eq(companies.id, id));
    return c?.name ?? "another company";
  }

  async function post(e: Engagement, fromCompanyId: string, kind: string, body: string) {
    await db.insert(engagementMessages).values({ engagementId: e.id, fromCompanyId, kind, body, createdAt: now() });
  }

  /**
   * Tells a company's CEO of a step. With `owner`, an agent's step can go to the owner as a card instead, when they set
   * requests from other companies to come straight to them. A step the owner took themselves never comes back to them.
   */
  async function wakeCeo(companyId: string, e: Engagement, note: string, causedByRunId?: string | null, owner?: OwnerText) {
    const [ceo] = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, companyId), eq(agents.role, "ceo")));
    if (!ceo || !wake) return;
    // The provider didn't write the title; it's the requester's text (R51).
    const title = companyId === e.providerCompanyId ? `\n${untrusted(await companyName(e.requesterCompanyId), `Title: ${e.title}`)}\n` : ` "${e.title}": `;
    const ceoNote = `Engagement ${e.id}${title}${note}`;
    const told = await wake({
      agentId: ceo.id,
      reason: "engagement",
      note: ceoNote,
      causedByRunId,
      ...(owner && causedByRunId ? { ownerCard: () => cards.raise(companyId, e, { ...owner, ceoNote }) } : {}),
    });
    // The CEO has the newer step, so a card about an older one would offer buttons that no longer fit.
    if ((told as { outcome?: string } | null | undefined)?.outcome !== "stepped_down") await cards.close(companyId, e, `something newer happened on “${e.title}” and the CEO was told, so this card is out of date`);
  }

  /** Terms as an owner reads them; an agent gets the same as JSON. The cost cap is not here: a card cuts this text, and never the cap. */
  function termLines(t: Terms): string {
    return [
      ...(t.scope ? [`Work: ${t.scope}`] : []),
      ...(t.deliverables ? [`Deliverables: ${t.deliverables}`] : []),
      ...(t.acceptanceCriteria?.length ? ["Done when:", ...t.acceptanceCriteria.map((c) => `- ${c}`)] : []),
    ].join("\n");
  }

  const dollars = (usd: number) => `$${usd.toFixed(2)}`;

  /** What accepting a counter-offer does to the cost cap, for the owner who pays. */
  function capLine(oldUsd: number | null, newUsd: number | undefined): string {
    if (newUsd != null && newUsd !== oldUsd) return `The most you pay: ${oldUsd == null ? "no limit" : dollars(oldUsd)} now, ${dollars(newUsd)} if you accept.`;
    return oldUsd == null ? "There is no limit on what you pay, and they don't ask for one." : `The most you pay stays at ${dollars(oldUsd)}.`;
  }

  /** Another company's words, marked as untrusted for the agent reading them (R51). */
  const from = async (companyId: string, text: string) => untrusted(await companyName(companyId), text);

  async function setStatus(e: Engagement, status: Engagement["status"], extra: Partial<Engagement> = {}) {
    const [row] = await db.update(engagements).set({ status, ...extra }).where(eq(engagements.id, e.id)).returning();
    return row!;
  }

  /** The owner's approval row dies with the engagement: closed by Boss Man, never answered (DR-061 Q4). */
  async function closeApprovalCards(e: Engagement) {
    const open = await db.select({ id: decisions.id, companyId: decisions.companyId, question: decisions.question }).from(decisions).where(and(eq(decisions.kind, "engagement"), eq(decisions.status, "open"), eq(decisions.companyId, e.providerCompanyId), sql`${decisions.context}->>'engagementId' = ${e.id}`));
    for (const d of open) await closeCardBySystem(db, d, `the engagement "${e.title}" is ${e.status.replace("_", " ")}`, { release: deps.release, now });
  }

  async function startWork(e: Engagement, causedByRunId?: string | null, actorCompanyId?: string) {
    const accepted = await setStatus(e, "accepted", { quietUntil: null });
    // The requester was promised a wake when the other side responds (BOS-3048); the side that just acted already knows.
    if (actorCompanyId !== e.requesterCompanyId) await wakeCeo(e.requesterCompanyId, accepted, "accepted, work is starting.", causedByRunId, { said: `${await companyName(e.providerCompanyId)} accepted ${titled(e.title)}. Work is starting.`, act: false });
    await wakeCeo(
      e.providerCompanyId,
      accepted,
      `the deal is agreed. Plan the work as tickets in your own company and pass engagementId "${e.id}" to create_ticket so the cost is charged back. Deliver with the engagement tool when it meets the acceptance criteria.`,
      causedByRunId,
    );
    return accepted;
  }

  /** Both sides agree. The owner approves first if the provider company requires it. */
  async function agree(e: Engagement, actor: Actor) {
    const [provider] = await db.select().from(companies).where(eq(companies.id, e.providerCompanyId));
    if (!provider?.ownerApprovesEngagements) return { engagement: await startWork(e, actor.runId, actor.companyId), note: "Agreed. Work can start." };
    const open = await db
      .select({ context: decisions.context })
      .from(decisions)
      .where(and(eq(decisions.kind, "engagement"), eq(decisions.status, "open"), eq(decisions.companyId, e.providerCompanyId)));
    if (!open.some((d) => (d.context as { engagementId?: string }).engagementId === e.id)) {
      const cap = e.budgetCapMicros != null ? `, capped at $${(e.budgetCapMicros / 1e6).toFixed(2)}` : ", with no cost cap";
      const requesterName = await companyName(e.requesterCompanyId);
      await db.insert(decisions).values({
        companyId: e.providerCompanyId,
        kind: "engagement",
        question: `${provider.name} has agreed to do "${e.title}" for ${requesterName}${cap}. Approve the work?`,
        options: ["Approve", "Reject"],
        recommendedOption: e.scope?.trim() ? "Approve" : NO_RECOMMENDATION,
        ...(e.scope?.trim() ? { recommendedWhy: cleanRecommendedWhy(`${requesterName} asked for this: ${e.scope}`) } : {}),
        raisedByAgentId: actor.agentId,
        context: { type: "engagement", engagementId: e.id },
      });
    }
    await post(e, e.providerCompanyId, "awaiting_approval", "Agreed; waiting for the owner to approve.");
    return { engagement: e, note: "Agreed. The owner approves before work starts; you'll be woken when they do." };
  }

  /** The strip above the owner's list (BOS-2427), over every engagement whatever the list's filters. */
  async function summarize() {
    const day = 86_400_000;
    const open = await db.select({ status: engagements.status, n: sql<string>`count(*)` }).from(engagements).where(inArray(engagements.status, OPEN)).groupBy(engagements.status);
    const byState: Record<string, number> = {};
    for (const o of open) byState[o.status] = Number(o.n);
    let waitingOnRequester = 0;
    let waitingOnProvider = 0;
    let other = 0;
    for (const [s, n] of Object.entries(byState)) {
      const side = WAITING_ON[s as Engagement["status"]];
      if (side === "requester") waitingOnRequester += n;
      else if (side === "provider") waitingOnProvider += n;
      else other += n;
    }
    const spend = await db
      .select({ basis: costEvents.basis, micros: sql<string>`coalesce(sum(${costEvents.costMicros}), 0)` })
      .from(costEvents)
      .where(and(isNotNull(costEvents.engagementId), isNotNull(costEvents.chargedCompanyId), sql`${costEvents.occurredAt} >= ${new Date(now().getTime() - 30 * day)}`))
      .groupBy(costEvents.basis);
    const micros = (b: string) => Number(spend.find((s) => s.basis === b)?.micros ?? 0) / 1e6;
    // Request to sign-off, for the engagements signed off in the last 90 days.
    const finished = await db
      .select({ days: sql<string>`extract(epoch from (max(${engagementMessages.createdAt}) - min(${engagements.createdAt}))) / 86400` })
      .from(engagementMessages)
      .innerJoin(engagements, eq(engagements.id, engagementMessages.engagementId))
      .where(and(eq(engagements.status, "signed_off"), eq(engagementMessages.kind, "signed_off")))
      .groupBy(engagementMessages.engagementId)
      .having(sql`max(${engagementMessages.createdAt}) >= ${new Date(now().getTime() - 90 * day)}`);
    const days = finished.map((f) => Number(f.days)).sort((a, b) => a - b);
    const mid = Math.floor(days.length / 2);
    const medianDaysToFinish = days.length === 0 ? null : days.length % 2 ? days[mid]! : (days[mid - 1]! + days[mid]!) / 2;
    return {
      openByState: byState,
      waitingOnRequester,
      waitingOnProvider,
      /** Open ones whose state sits on neither side; the strip says so when this is above 0. */
      waitingOnOther: other,
      spend30dPlanUseUsd: micros("list_estimate"),
      spend30dPayAsYouGoUsd: micros("billed"),
      medianDaysToFinish,
      finishedCount: days.length,
    };
  }

  return {
    setWakeHook(hook: WakeHook) {
      wake = hook;
    },

    async request(
      actor: Actor,
      input: { providerCompanyId: string; title: string; scope: string; deliverables?: string; acceptanceCriteria: string[]; budgetCapUsd?: number; requesterProjectId?: string | null },
    ) {
      if (input.providerCompanyId === actor.companyId) throw new EngagementError(422, "A company can't engage itself; create a ticket instead.");
      guard(input.title, input.scope, input.deliverables, ...input.acceptanceCriteria);
      if (input.requesterProjectId) {
        const [p] = await db.select({ id: projects.id }).from(projects).where(and(eq(projects.id, input.requesterProjectId), eq(projects.companyId, actor.companyId)));
        if (!p) throw new EngagementError(422, "That project isn't in the requesting company.");
      }
      const [e] = await db
        .insert(engagements)
        .values({
          requesterCompanyId: actor.companyId,
          requesterProjectId: input.requesterProjectId ?? null,
          providerCompanyId: input.providerCompanyId,
          title: input.title,
          scope: input.scope,
          deliverables: input.deliverables ?? null,
          acceptanceCriteria: input.acceptanceCriteria,
          budgetCapMicros: input.budgetCapUsd != null ? usdToMicros(input.budgetCapUsd) : null,
          createdAt: now(),
        })
        .returning();
      await post(e!, actor.companyId, "requested", input.scope);
      const fromName = await companyName(actor.companyId);
      await wakeCeo(
        input.providerCompanyId,
        e!,
        `${fromName} asks for this work.\n${untrusted(fromName, `Scope: ${input.scope}\nAcceptance criteria: ${input.acceptanceCriteria.join("; ")}`)}${input.budgetCapUsd != null ? `\nCost cap: $${input.budgetCapUsd}` : ""}\nUse the engagement tool to accept, reject, or counter with changed terms.`,
        actor.runId,
        {
          said: [
            `${fromName} asks your company for this work: ${titled(input.title)}.`,
            `They wrote:\n${theyWrote(termLines({ scope: input.scope, deliverables: input.deliverables, acceptanceCriteria: input.acceptanceCriteria }), 1200)}`,
            input.budgetCapUsd != null ? `They pay up to $${input.budgetCapUsd.toFixed(2)}.` : "They set no cost cap.",
          ].join("\n\n"),
          act: true,
        },
      );
      return e!;
    },

    /** One step in the lifecycle, taken by the requester's or the provider's side. */
    async act(id: string, actor: Actor, a: EngagementAction) {
      const done = await this.take(id, actor, a);
      // The step this company's own card asked for is taken. A message or an agreed later date doesn't settle it.
      if (a.action !== "message" && a.action !== "quiet") await cards.close(actor.companyId, done.engagement, `your company has acted on “${done.engagement.title}” since, so this card is out of date`);
      return done;
    },

    /** The step itself; act() is the way in. */
    async take(id: string, actor: Actor, a: EngagementAction): Promise<{ engagement: Engagement; note: string }> {
      let e = await load(id);
      const side = actor.companyId === e.requesterCompanyId ? "requester" : actor.companyId === e.providerCompanyId ? "provider" : null;
      if (!side) throw new EngagementError(404, "No such engagement.");
      const rule = RULES[a.action];
      if (rule.side !== "either" && rule.side !== side) throw new EngagementError(403, `Only the ${rule.side} can ${a.action.replace("_", " ")}.`);
      if (!rule.from.includes(e.status)) throw new EngagementError(409, `Can't ${a.action.replace("_", " ")} an engagement that is ${e.status.replace("_", " ")}.`);
      const other = side === "requester" ? e.providerCompanyId : e.requesterCompanyId;

      switch (a.action) {
        case "accept":
          await post(e, actor.companyId, "accepted", "Accepted.");
          return agree(e, actor);
        case "reject":
          guard(a.message);
          e = await setStatus(e, "rejected");
          await closeApprovalCards(e);
          await post(e, actor.companyId, "rejected", a.message ?? "Declined.");
          await wakeCeo(other, e, `${await companyName(actor.companyId)} declined.\n${await from(actor.companyId, a.message ?? "No reason given.")}\nFind another way, or drop the dependency on it.`, actor.runId, {
            said: `${await companyName(actor.companyId)} declined ${titled(e.title)}.\n\n${a.message ? `They wrote:\n${theyWrote(a.message)}` : "They gave no reason."}`,
            act: true,
          });
          return { engagement: e, note: "Declined." };
        case "counter": {
          guard(a.message, a.scope, a.deliverables, ...(a.acceptanceCriteria ?? []));
          // An empty list proposes nothing: accepting it must not wipe the criteria the card says stay.
          const terms: Terms = { scope: a.scope, deliverables: a.deliverables, acceptanceCriteria: a.acceptanceCriteria?.length ? a.acceptanceCriteria : undefined, budgetCapUsd: a.budgetCapUsd };
          const capNow = e.budgetCapMicros != null ? e.budgetCapMicros / 1e6 : null;
          const changes = termLines(terms);
          e = await setStatus(e, "countered", { counterTerms: terms, quietUntil: null });
          // The thread is where the owner reads the proposed terms in full; the card may cut them.
          const newCap = a.budgetCapUsd != null && a.budgetCapUsd !== capNow;
          const inFull = [
            ...(changes ? [changes] : []),
            ...(a.budgetCapUsd != null ? [`Cost cap: ${dollars(a.budgetCapUsd)} ${newCap ? `instead of ${capNow == null ? "no cap" : dollars(capNow)}` : "(no change)"}`] : []),
          ];
          await post(e, actor.companyId, "countered", [a.message, ...(inFull.length ? [`Proposed terms:\n${inFull.join("\n")}`] : [])].join("\n\n"));
          await wakeCeo(other, e, `${await companyName(actor.companyId)} proposes changes.\n${await from(actor.companyId, `${a.message}\nProposed terms: ${JSON.stringify(terms)}`)}\nUse the engagement tool to accept_counter, or withdraw.`, actor.runId, {
            said: [
              `${await companyName(actor.companyId)} wants to change the terms of ${titled(e.title)}.`,
              capLine(capNow, a.budgetCapUsd),
              `They wrote:\n${theyWrote(a.message)}`,
              ...(changes ? [`What they want to change in the work (anything not listed stays as you asked):\n${theyWrote(changes, 1200)}`] : []),
              ...(!changes && !newCap ? ["They didn't name any new terms. If you accept, the request stays as you wrote it."] : []),
            ].join("\n\n"),
            act: true,
          });
          return { engagement: e, note: "Counter-proposal sent." };
        }
        case "accept_counter": {
          const t = (e.counterTerms ?? {}) as Terms;
          e = await setStatus(e, "requested", {
            quietUntil: null,
            counterTerms: null,
            ...(t.scope ? { scope: t.scope } : {}),
            ...(t.deliverables ? { deliverables: t.deliverables } : {}),
            ...(t.acceptanceCriteria ? { acceptanceCriteria: t.acceptanceCriteria } : {}),
            ...(t.budgetCapUsd != null ? { budgetCapMicros: usdToMicros(t.budgetCapUsd) } : {}),
          });
          await post(e, actor.companyId, "accepted", "Accepted the proposed changes.");
          return agree(e, actor);
        }
        case "withdraw":
          guard(a.message);
          e = await setStatus(e, "rejected");
          await closeApprovalCards(e);
          await post(e, actor.companyId, "withdrawn", a.message ?? "Withdrawn.");
          await wakeCeo(other, e, "the requester withdrew it. Stop any work on it.", actor.runId, {
            said: `${await companyName(actor.companyId)} withdrew ${titled(e.title)}.${a.message ? `\n\nThey wrote:\n${theyWrote(a.message)}` : ""}\n\nIf your company had already started on it, that work carries on until someone stops it.`,
            act: true,
          });
          return { engagement: e, note: "Withdrawn." };
        case "message":
          guard(a.message);
          await post(e, actor.companyId, "message", a.message);
          await wakeCeo(other, e, `new message from ${await companyName(actor.companyId)}:\n${await from(actor.companyId, a.message)}`, actor.runId, {
            said: `${await companyName(actor.companyId)} sent a message about ${titled(e.title)}:\n${theyWrote(a.message, 1200)}`,
            act: true,
            aside: true,
          });
          return { engagement: e, note: "Sent." };
        case "deliver": {
          guard(a.summary, ...(a.refs ?? []));
          e = await setStatus(e, "delivered", { delivery: { summary: a.summary, refs: a.refs ?? [], at: now().toISOString() }, quietUntil: null });
          await post(e, actor.companyId, "delivered", [a.summary, ...(a.refs ?? []).map((r) => `- ${r}`)].join("\n"));
          await wakeCeo(
            other,
            e,
            `${await companyName(actor.companyId)} has delivered:\n${await from(actor.companyId, [a.summary, ...(a.refs ?? []).map((r) => `- ${r}`)].join("\n"))}\nCheck it against your acceptance criteria (${(e.acceptanceCriteria as string[]).join("; ")}), then sign_off or request_revision.`,
            actor.runId,
            {
              said: [
                `${await companyName(actor.companyId)} delivered ${titled(e.title)}.`,
                `They wrote:\n${theyWrote([a.summary, ...(a.refs ?? []).map((r) => `- ${r}`)].join("\n"), 1200)}`,
                // One line each: a criterion can be theirs, from a counter-offer that was accepted.
                `You asked for:\n${(e.acceptanceCriteria as string[]).map((c) => `- ${c.replace(/\s+/g, " ").trim()}`).join("\n")}`,
              ].join("\n\n"),
              act: true,
            },
          );
          return { engagement: e, note: "Delivered. The requester signs off or asks for a revision." };
        }
        case "sign_off": {
          guard(a.message);
          e = await setStatus(e, "signed_off");
          await post(e, actor.companyId, "signed_off", a.message ?? "Signed off.");
          // The requester's tickets that waited on this can move.
          const blocked = await db.select({ id: ticketDependencies.blockedTicketId }).from(ticketDependencies).where(eq(ticketDependencies.blockerEngagementId, e.id));
          for (const b of blocked) await deps.release(b.id);
          return { engagement: e, note: "Signed off." };
        }
        case "request_revision":
          guard(a.message);
          e = await setStatus(e, "in_progress", { quietUntil: null });
          await post(e, actor.companyId, "revision_requested", a.message);
          await wakeCeo(other, e, `${await companyName(actor.companyId)} asks for a revision:\n${await from(actor.companyId, a.message)}`, actor.runId, {
            said: `${await companyName(actor.companyId)} asks for changes to ${titled(e.title)} before signing it off.\n\nThey wrote:\n${theyWrote(a.message, 1200)}`,
            act: true,
          });
          return { engagement: e, note: "Revision requested." };
        case "quiet": {
          guard(a.message);
          const until = new Date(a.quietUntil);
          if (!Number.isFinite(until.getTime())) throw new EngagementError(422, "Give a real date for the quiet-until day.");
          if (until.getTime() <= now().getTime()) throw new EngagementError(422, "The quiet-until day must be in the future.");
          if (until.getTime() > now().getTime() + QUIET_MAX_MS) throw new EngagementError(422, "The quiet-until day can be at most 30 days ahead.");
          e = await setStatus(e, e.status, { quietUntil: until });
          await post(e, actor.companyId, "quiet_until", [a.message ?? "Agreed to pick this up later.", `Both sides treat it as quiet until ${until.toISOString().slice(0, 10)}.`].join("\n"));
          await wakeCeo(other, e, `${await companyName(actor.companyId)} set this quiet until ${until.toISOString().slice(0, 10)}, so nothing here needs attention before then.${a.message ? `\n${await from(actor.companyId, a.message)}` : ""}`, actor.runId, {
            said: `${await companyName(actor.companyId)} set ${titled(e.title)} aside until ${formatDate("en-GB", until, { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" })}. Boss Man won't remind you about it before then.${a.message ? `\n\nThey wrote:\n${theyWrote(a.message)}` : ""}`,
            act: false,
            aside: true,
          });
          return { engagement: e, note: `Set quiet until ${until.toISOString().slice(0, 10)}.` };
        }
      }
    },

    /** The owner's answer to an approval row. */
    async approve(id: string, approved: boolean) {
      const e = await load(id);
      if (!["requested", "countered"].includes(e.status)) return e;
      if (approved) {
        await post(e, e.providerCompanyId, "approved", "The owner approved the work.");
        return startWork(e);
      }
      const rejected = await setStatus(e, "rejected");
      await post(e, e.providerCompanyId, "rejected", "The owner declined this work.");
      await wakeCeo(e.requesterCompanyId, rejected, "the owner declined it. Find another way, or drop the dependency on it.");
      return rejected;
    },

    /**
     * The owner's answer to a card that came straight to them (BOS-3538). A button takes the step. "Let the CEO handle
     * it", the owner's own words, or a note with any answer goes to the CEO with what the CEO would have been told, and
     * so does a step that can't be taken any more: nothing the owner says is lost.
     */
    async answerStep(companyId: string, ctx: EngagementStepContext, answer: string, note?: string | null) {
      const id = ctx.engagementId;
      const taken: Record<string, () => Promise<unknown>> = id
        ? {
            [STEP_APPROVE]: () => this.approveStep(id, companyId, true),
            [STEP_REJECT]: () => this.approveStep(id, companyId, false),
            [STEP_ACCEPT_CHANGES]: () => this.act(id, { companyId, agentId: null }, { action: "accept_counter" }),
            [STEP_WITHDRAW]: () => this.act(id, { companyId, agentId: null }, { action: "withdraw" }),
            [STEP_SIGN_OFF]: () => this.act(id, { companyId, agentId: null }, { action: "sign_off" }),
          }
        : {};
      const step = Object.hasOwn(taken, answer) ? taken[answer] : undefined;
      let failed: string | null = null;
      if (step) {
        try {
          await step();
        } catch (err) {
          if (!(err instanceof EngagementError)) throw err;
          failed = err.message;
        }
      }
      const words = note?.trim();
      if (!failed && !words && (step || answer === STEP_GOT_IT)) return;
      const [ceo] = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, companyId), eq(agents.role, "ceo")));
      if (!ceo || !wake) return;
      const said = failed
        ? `The owner answered “${answer}” on their card, but it could not be done: ${failed} Tell them how it stands now, and take the step they wanted if it is still possible.`
        : step
          ? `The owner already answered “${answer}” on their card, and it is done; the text above is from before that.`
          : `The owner got this as a card and answered “${answer}”. Act on it with the engagement tool.`;
      await wake({ agentId: ceo.id, reason: "engagement", priority: 2, note: `${ctx.ceoNote}\n\n${said}${words ? ` Their note: ${words}` : ""}` });
    },

    /** The owner's yes or no to a request on their own card, refused when the engagement has moved on since. */
    async approveStep(id: string, companyId: string, approved: boolean) {
      const e = await load(id);
      if (companyId !== e.providerCompanyId || e.status !== "requested") throw new EngagementError(409, `The engagement is ${e.status.replace("_", " ")} now.`);
      const done = await this.approve(id, approved);
      await closeApprovalCards(done);
      return done;
    },

    /** A provider ticket that does work for the engagement; the first one moves it to in progress. */
    async linkTicket(engagementId: string, providerCompanyId: string) {
      const e = await load(engagementId);
      if (e.providerCompanyId !== providerCompanyId) throw new EngagementError(422, "Only the providing company's tickets can do an engagement's work.");
      if (!["accepted", "in_progress"].includes(e.status)) throw new EngagementError(409, `The engagement is ${e.status.replace("_", " ")}; work starts once it is accepted.`);
      if (e.status === "accepted") await setStatus(e, "in_progress", { quietUntil: null });
      return e;
    },

    /** Status, terms and thread: everything either side may see. */
    async view(id: string, companyId?: string, all = false) {
      const e = await load(id);
      if (companyId && companyId !== e.requesterCompanyId && companyId !== e.providerCompanyId) throw new EngagementError(404, "No such engagement.");
      const thread = await db
        .select({ from: companies.name, fromCompanyId: engagementMessages.fromCompanyId, kind: engagementMessages.kind, body: engagementMessages.body, at: engagementMessages.createdAt })
        .from(engagementMessages)
        .innerJoin(companies, eq(companies.id, engagementMessages.fromCompanyId))
        .where(eq(engagementMessages.engagementId, id))
        .orderBy(asc(engagementMessages.createdAt));
      // For an agent of one side, everything the other side wrote is untrusted (R51).
      const theirs = companyId ? (companyId === e.requesterCompanyId ? e.providerCompanyId : e.requesterCompanyId) : null;
      const theirName = theirs ? await companyName(theirs) : null;
      const mark = (text: string, authorCompanyId: string) => (theirs && authorCompanyId === theirs ? untrusted(theirName!, text) : text);
      // The provider's own tickets (BOS-2368): shown to the provider and the owner's all-companies view, never to the requester.
      const showWork = !companyId || companyId === e.providerCompanyId;
      const work = showWork ? await workTickets(e) : [];
      return {
        ...(theirs ? { notice: UNTRUSTED_NOTE } : {}),
        ...(showWork ? { tickets: work } : {}),
        id: e.id,
        title: mark(e.title, e.requesterCompanyId),
        status: e.status,
        requester: await companyName(e.requesterCompanyId),
        provider: await companyName(e.providerCompanyId),
        scope: mark(e.scope, e.requesterCompanyId),
        deliverables: e.deliverables ? mark(e.deliverables, e.requesterCompanyId) : null,
        acceptanceCriteria: e.acceptanceCriteria,
        budgetCapUsd: e.budgetCapMicros != null ? e.budgetCapMicros / 1e6 : null,
        // What the requester has been charged so far (R26).
        spentUsd:
          Number(
            (
              await db
                .select({ micros: sql<string>`coalesce(sum(${costEvents.costMicros}), 0)` })
                .from(costEvents)
                .where(and(eq(costEvents.engagementId, e.id), isNotNull(costEvents.chargedCompanyId)))
            )[0]?.micros ?? 0,
          ) / 1e6,
        counterTerms: e.counterTerms && theirs === e.providerCompanyId ? untrusted(theirName!, JSON.stringify(e.counterTerms)) : e.counterTerms,
        delivery: e.delivery && theirs === e.providerCompanyId ? untrusted(theirName!, JSON.stringify(e.delivery)) : e.delivery,
        /** BOS-4301: the agreed later date, while it is still ahead; the sweep stays quiet on it until then. */
        quietUntil: e.quietUntil && e.quietUntil.getTime() > now().getTime() ? e.quietUntil.toISOString() : null,
        ...(!all && thread.length > THREAD_SHOWN ? { earlierNotShown: `${thread.length - THREAD_SHOWN} earlier messages not shown; pass all: true to see the whole thread.` } : {}),
        thread: (all ? thread : thread.slice(-THREAD_SHOWN)).map((m) => ({ ...m, body: mark(m.body, m.fromCompanyId) })),
      };
    },

    /** Newest first, one page at a time (BOS-2165): the page polls it and the MCP list puts it in an agent's context. */
    async list(companyId?: string, page: Page & { status?: Engagement["status"] | "open"; q?: string } = {}) {
      const statusFilter = !page.status ? undefined : page.status === "open" ? inArray(engagements.status, OPEN) : eq(engagements.status, page.status);
      // Text search (BOS-2315): the title or either company's name, case-insensitive; % and _ are literal.
      const text = page.q?.trim();
      const like = text ? `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : "";
      const textFilter = text
        ? or(
            sql`${engagements.title} ilike ${like}`,
            sql`${engagements.requesterCompanyId} in (select id from companies where name ilike ${like})`,
            sql`${engagements.providerCompanyId} in (select id from companies where name ilike ${like})`,
          )
        : undefined;
      const rows = await db
        .select()
        .from(engagements)
        .where(and(statusFilter, textFilter,companyId ? or(eq(engagements.requesterCompanyId, companyId), eq(engagements.providerCompanyId, companyId)) : undefined, page.before ? olderThan(engagements, engagements, page.before) : undefined))
        .orderBy(desc(engagements.createdAt), desc(engagements.id))
        .limit(pageLimit(page.limit));
      const ids = [...new Set(rows.flatMap((r) => [r.requesterCompanyId, r.providerCompanyId]))];
      const names = new Map(ids.length ? (await db.select({ id: companies.id, name: companies.name }).from(companies).where(inArray(companies.id, ids))).map((c) => [c.id, c.name]) : []);
      // When each row's state began (BOS-2427): the newest step in its thread (a plain message changes no state).
      const since = new Map<string, Date>();
      if (rows.length) {
        const steps = await db
          .select({ engagementId: engagementMessages.engagementId, at: sql<Date>`max(${engagementMessages.createdAt})` })
          .from(engagementMessages)
          .where(and(inArray(engagementMessages.engagementId, rows.map((r) => r.id)), sql`${engagementMessages.kind} <> 'message'`))
          .groupBy(engagementMessages.engagementId);
        for (const s of steps) since.set(s.engagementId, new Date(s.at));
      }
      const out = rows.map((r) => ({
        id: r.id,
        title: r.title,
        status: r.status,
        requester: names.get(r.requesterCompanyId),
        provider: names.get(r.providerCompanyId),
        budgetCapUsd: r.budgetCapMicros != null ? r.budgetCapMicros / 1e6 : null,
        stateSince: (since.get(r.id) ?? r.createdAt).toISOString(),
      }));
      // The owner's first page (all companies, newest) carries the summary strip on its first row, so the route stays an array
      // and an agent's company-scoped list never sees it.
      if (companyId || page.before || out.length === 0) return out;
      const summary = await summarize();
      return out.map((r, i) => ({ ...r, summary: i === 0 ? summary : undefined }));
    },
  };
}
