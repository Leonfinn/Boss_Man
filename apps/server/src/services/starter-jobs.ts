// BOS-3264: the starter regular jobs. When a company that has picked a purpose hires the role that does a job, Boss Man
// opens the job's standing ticket with its schedule (BOS-3263) and, where the job keeps a log, the log's wiki page.
//
// One company record per job (a settings row, claimed with an insert that cannot happen twice) keeps a job from being
// made twice by two hires at once, a second press of a button, or a later hire; and it keeps a job the owner removed
// from coming back. A company with no purpose is an existing company and is left alone: it gets these only when the
// recommended-setup checklist asks for one (`ensure` with `only`). The job is created in Backlog with no wake: its
// assignee is woken when the schedule first reopens it.
import { and, asc, eq, isNull } from "drizzle-orm";
import { STARTER_JOBS, type StarterJob, type StarterJobOwner } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { agents, companies, projects, settings, tickets, wikiPages } from "../db/schema.js";
import { record } from "./activity.js";
import { pageSlug, type wikiService } from "./wiki.js";
import type { workService } from "./work.js";

type StarterJobKey = StarterJob["key"];
const claimKey = (companyId: string, key: StarterJobKey) => `starter-job:${companyId}:${key}`;

export type StarterJobsDeps = {
  work: Pick<ReturnType<typeof workService>, "createTicket" | "updateTicket">;
  wiki: Pick<ReturnType<typeof wikiService>, "write">;
};

type Team = Array<{ id: string; role: string; template: string | null }>;

/** The agent that does a job, or null while the role is not hired. */
function ownerOf(owner: StarterJobOwner, team: Team): string | null {
  const ceo = team.find((a) => a.role === "ceo")?.id ?? null;
  if (owner === "ceo") return ceo;
  if (owner === "product-manager") return team.find((a) => a.template === "product-manager")?.id ?? null;
  return team.find((a) => a.template === "senior-dev")?.id ?? ceo;
}

export function starterJobsService(db: Db, deps: StarterJobsDeps) {
  /** The log page's address, creating the page when the company has none (a page the owner moved to the bin is left there). */
  async function logPage(companyId: string, job: StarterJob): Promise<string | null> {
    const log = job.log;
    if (!log) return null;
    const slug = pageSlug(log.folder, log.title);
    const [page] = await db.select({ deletedAt: wikiPages.deletedAt }).from(wikiPages).where(and(eq(wikiPages.companyId, companyId), eq(wikiPages.slug, slug)));
    if (page?.deletedAt) return null;
    if (!page) await deps.wiki.write(companyId, { slug, folder: log.folder, title: log.title, body: `# ${log.title}\n\n${log.intro}`, agentId: null, runId: null });
    return slug;
  }

  /** Makes one job for a company, once. Returns the new ticket's id, or null when it was already made (or cannot be yet). */
  async function make(companyId: string, projectId: string, job: StarterJob, assignee: string): Promise<string | null> {
    // The claim is the guard: only one caller's insert goes through, so two hires at once make one ticket.
    const claimed = await db.insert(settings).values({ key: claimKey(companyId, job.key), value: { ticketId: null } }).onConflictDoNothing().returning({ key: settings.key });
    if (!claimed.length) return null;
    try {
      const slug = await logPage(companyId, job);
      const body = job.body.replace("{log}", slug ? `the wiki page [[${slug}]]` : "the log");
      const t = await deps.work.createTicket(projectId, { title: job.title, body, noCode: true, risk: "low", state: "backlog", createdBySystem: true });
      // Assigned directly rather than at creation: an assignment in Backlog would wake the assignee for nothing. The
      // schedule's first reopening wakes them.
      await db.update(tickets).set({ assigneeAgentId: assignee }).where(eq(tickets.id, t.id));
      await deps.work.updateTicket(t.id, { recurSchedule: job.schedule });
      await db.update(settings).set({ value: { ticketId: t.id } }).where(eq(settings.key, claimKey(companyId, job.key)));
      await record(db, { companyId, ticketId: t.id, agentId: null, kind: "regular job started", summary: `Boss Man started the regular job "${job.title}" because its role is on the team` });
      return t.id;
    } catch (err) {
      // Nothing was made: free the claim so the next hire or press tries again.
      await db.delete(settings).where(eq(settings.key, claimKey(companyId, job.key)));
      throw err;
    }
  }

  return {
    /**
     * Creates every starter job whose role is on the team and that the company does not have yet. Safe to run any number
     * of times. `only` limits it to some jobs (the checklist's one job at a time) and also lets a company with no purpose
     * have them; without it, a company with no purpose is left alone.
     */
    async ensure(companyId: string, opts: { only?: StarterJobKey[] } = {}): Promise<{ made: string[] }> {
      const [c] = await db.select({ purpose: companies.purpose }).from(companies).where(eq(companies.id, companyId));
      if (!c || (!c.purpose && !opts.only)) return { made: [] };
      // The job lives on the company's oldest live project; a company with no project yet gets its jobs when it adds one.
      const [project] = await db.select({ id: projects.id }).from(projects).where(and(eq(projects.companyId, companyId), isNull(projects.archivedAt))).orderBy(asc(projects.createdAt)).limit(1);
      if (!project) return { made: [] };
      const team = await db.select({ id: agents.id, role: agents.role, template: agents.template }).from(agents).where(and(eq(agents.companyId, companyId), isNull(agents.retiredAt)));
      const made: string[] = [];
      for (const job of STARTER_JOBS) {
        if (opts.only && !opts.only.includes(job.key)) continue;
        const who = ownerOf(job.owner, team);
        if (!who) continue;
        const id = await make(companyId, project.id, job, who);
        if (id) made.push(job.key);
      }
      await this.handOverCockUps(companyId, team);
      return { made };
    },

    /** The starter jobs this company already has a record for (BOS-3265), with the ticket each made. */
    async made(companyId: string): Promise<Map<StarterJobKey, string | null>> {
      const out = new Map<StarterJobKey, string | null>();
      for (const job of STARTER_JOBS) {
        const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, claimKey(companyId, job.key)));
        if (row) out.set(job.key, (row.value as { ticketId?: string | null }).ticketId ?? null);
      }
      return out;
    },

    /**
     * Undoes one job the checklist started (BOS-3265): the standing ticket stops reopening and is cancelled, and the
     * company's record is freed so the job can be started again from the checklist. The log page is left as it is.
     */
    async undo(companyId: string, key: StarterJobKey, ticketId: string | null): Promise<void> {
      if (ticketId) await deps.work.updateTicket(ticketId, { recurSchedule: null, state: "done", outcome: "cancelled" });
      await db.delete(settings).where(eq(settings.key, claimKey(companyId, key)));
    },

    /**
     * The weekly cock-ups review goes to the senior developer once one is hired, if the CEO still holds it. Returns the
     * moved ticket and its previous holder, so a team Undo can give it back (BOS-4645).
     */
    async handOverCockUps(companyId: string, team?: Team): Promise<{ ticketId: string; from: string } | null> {
      const members = team ?? (await db.select({ id: agents.id, role: agents.role, template: agents.template }).from(agents).where(and(eq(agents.companyId, companyId), isNull(agents.retiredAt))));
      const senior = members.find((a) => a.template === "senior-dev")?.id;
      const ceo = members.find((a) => a.role === "ceo")?.id;
      if (!senior || !ceo) return null;
      const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, claimKey(companyId, "cock-ups-review")));
      const ticketId = (row?.value as { ticketId?: string | null } | undefined)?.ticketId;
      if (!ticketId) return null;
      const moved = await db.update(tickets).set({ assigneeAgentId: senior }).where(and(eq(tickets.id, ticketId), eq(tickets.assigneeAgentId, ceo))).returning({ id: tickets.id });
      if (!moved.length) return null;
      await record(db, { companyId, ticketId, agentId: null, kind: "regular job handed over", summary: "The weekly cock-ups review now belongs to the senior developer, who has been hired" });
      return { ticketId, from: ceo };
    },
  };
}
