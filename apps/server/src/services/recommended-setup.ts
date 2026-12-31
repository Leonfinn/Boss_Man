// Recommended setup for existing companies (BOS-3265, from the BOS-3229 spec, "Existing companies"). the Company group of Settings
// lists each part of the recommended setup that differs from the company today, and the owner applies it, or undoes it,
// one row at a time. Nothing is changed by listing, and nothing turns on an extra model or provider: every hire runs on
// the model the CEO already runs on (setup.hireStarterTeam).
//
// What an Apply changed is kept in one settings row per company (`recommended-setup:<company>`), with what the Undo needs
// to put it back, so an applied row stays on the list until it is undone. Every row is keyed so the same part is the same
// row on every load.
import { and, asc, eq, isNull } from "drizzle-orm";
import { STARTER_JOBS, STARTER_LESSONS, TOGGLE_INFO, builtInRulesFor, duplicateRuleLines, duplicatedRuleTitle, missingTemplateLines, presetToggles, ruleKey, templateById, toggleChanges, toggleWords, withTemplateLines, withoutTemplateLines, PURPOSE_TOGGLES, type PurposeToggle, type RecommendedItem, type RecommendedSetup } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { agents, companies, projects, settings, tickets } from "../db/schema.js";
import { record } from "./activity.js";
import { mergeToggles, togglesOf } from "./purpose.js";
import { editBriefBody, lessonsPageRow } from "./project-brief.js";
import { getStandingRules, setStandingRules } from "./standing-rules.js";
import { LESSONS_CAP, addLesson, lessonsFrom, normalizeLesson, removeLessonLine } from "./wiki.js";
import type { agentsService } from "./agents.js";
import type { setupService } from "./setup.js";
import type { starterJobsService } from "./starter-jobs.js";

export class RecommendedError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export type RecommendedDeps = {
  setup: Pick<ReturnType<typeof setupService>, "starterTeam" | "hireStarterTeam">;
  agents: Pick<ReturnType<typeof agentsService>, "update" | "retire">;
  starterJobs: Pick<ReturnType<typeof starterJobsService>, "ensure" | "made" | "undo" | "handOverCockUps">;
};

type Undo = Record<string, unknown>;
type Applied = Record<string, { at: string; undo: Undo }>;
const recordKey = (companyId: string) => `recommended-setup:${companyId}`;

async function readApplied(db: Db, companyId: string): Promise<Applied> {
  const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, recordKey(companyId)));
  return ((row?.value as { applied?: Applied } | undefined)?.applied ?? {}) as Applied;
}
async function writeApplied(db: Db, companyId: string, applied: Applied) {
  await db.insert(settings).values({ key: recordKey(companyId), value: { applied } }).onConflictDoUpdate({ target: settings.key, set: { value: { applied } } });
}

const lessonKey = (l: string) => normalizeLesson(l).toLowerCase();

export function recommendedSetupService(db: Db, deps: RecommendedDeps) {
  /** The lessons of the four starter ones a brief does not hold yet; null when the project has no live brief. */
  async function missingLessons(companyId: string, projectId: string): Promise<{ missing: string[]; room: boolean } | null> {
    const page = await lessonsPageRow(db, companyId, projectId);
    if (!page || page.deletedAt) return null;
    const have = lessonsFrom(page.body);
    const haveKeys = new Set(have.map(lessonKey));
    const missing = STARTER_LESSONS.filter((l) => !haveKeys.has(lessonKey(l)));
    return { missing, room: have.length + missing.length <= LESSONS_CAP };
  }

  async function list(companyId: string): Promise<RecommendedSetup | null> {
    const [c] = await db.select({ purpose: companies.purpose, toggles: companies.purposeToggles, rules: companies.standingRules }).from(companies).where(eq(companies.id, companyId));
    if (!c) return null;
    const applied = await readApplied(db, companyId);
    const items: RecommendedItem[] = [];
    const seen = new Set<string>();
    const push = (it: RecommendedItem) => {
      seen.add(it.key);
      items.push(applied[it.key] ? { ...it, status: "applied", canApply: true } : it);
    };

    // 1. The purpose. Picking one needs a choice among four, so this row points at the Purpose section instead of a button.
    // BOS-3864: with no purpose there is no recommended setup to list yet, so the owner sees only this one prompt rather
    // than twenty-odd rows; the rest fills in once a purpose is picked.
    if (!c.purpose) {
      push({ key: "purpose", kind: "purpose", title: "Pick what this company is for", what: "The purpose sets the starter team, the review wording and the toggles for you, as a preset you can change. Until you pick one, nothing below it changes.", lines: [], status: "todo", canApply: false, blockedBy: "Pick one in the Purpose section above, then the rest of this list fills in.", jumpTo: "purpose-h" });
    } else {
      // Everything below is part of the recommended setup a purpose selects, so it is listed only once one is picked.

      // 2. The starter team (the roles come from the purpose).
      {
        const team = await deps.setup.starterTeam(companyId);
        if (team && (!team.hired || applied.team)) {
          const [ceo] = await db.select({ fundingSourceId: agents.fundingSourceId }).from(agents).where(and(eq(agents.companyId, companyId), eq(agents.role, "ceo")));
          const blockedBy = ceo?.fundingSourceId ? undefined : "Set what pays for the CEO first, so the starter team can run on the same account.";
          push({ key: "team", kind: "team", title: "Hire the starter team", what: "Hires the roles below on the model your CEO already runs on, starts the Wiki Maintainer, and names the second reviewer for medium-risk work. No extra model or provider is switched on.", lines: team.roles.map((r) => `${r.name}: ${r.why}`), status: "todo", canApply: !blockedBy, ...(blockedBy ? { blockedBy } : {}) });
        }
      }

      // 3. New template lines for each agent hired from a template.
      const team = await db.select({ id: agents.id, name: agents.name, template: agents.template, instructions: agents.instructions }).from(agents).where(and(eq(agents.companyId, companyId), isNull(agents.retiredAt)));
      const codeRules = togglesOf(c.toggles).codeRules;
      for (const a of team) {
        const tpl = templateById(a.template);
        if (!tpl) continue;
        const missing = missingTemplateLines(tpl, a.instructions ?? tpl.instructions, codeRules);
        if (missing.length || applied[`lines:${a.id}`]) {
          push({ key: `lines:${a.id}`, kind: "lines", title: `Add the new ${tpl.title} lines to ${a.name}`, what: `Adds these lines to the end of ${a.name}'s own instructions. Nothing else in them changes.`, lines: missing.length ? missing : ((applied[`lines:${a.id}`]?.undo.lines as string[] | undefined) ?? []), status: "todo", canApply: true });
        }
      }

      // 4. The four starter lessons, for each project that already has a brief.
      const projs = await db.select({ id: projects.id, name: projects.name }).from(projects).where(and(eq(projects.companyId, companyId), isNull(projects.archivedAt))).orderBy(asc(projects.createdAt));
      for (const p of projs) {
        const m = await missingLessons(companyId, p.id);
        if (!m) continue;
        if (m.missing.length || applied[`lessons:${p.id}`]) {
          const tooFull = !!m.missing.length && !m.room;
          push({ key: `lessons:${p.id}`, kind: "lessons", title: `Add the 4 starter lessons to ${p.name}`, what: `Adds the process lessons below to the Lessons section of ${p.name}'s project brief, so the team doesn't relearn them.`, lines: m.missing.length ? m.missing : [...STARTER_LESSONS], status: "todo", canApply: !tooFull, ...(tooFull ? { blockedBy: "The brief's Lessons section has too little room. Remove a lesson from it first." } : {}) });
        }
      }

      // 5. Each starter regular job the company doesn't have.
      const made = await deps.starterJobs.made(companyId);
      const hasRecurring = await db.select({ title: tickets.title, schedule: tickets.recurSchedule }).from(tickets).where(eq(tickets.companyId, companyId));
      const team2 = team.map((a) => a.template);
      for (const job of STARTER_JOBS) {
        const key = `job:${job.key}`;
        const own = hasRecurring.some((t) => t.schedule && t.title === job.title);
        if ((made.has(job.key) || own) && !applied[key]) continue;
        const roleHired = job.owner === "product-manager" ? team2.includes("product-manager") : true;
        const noProject = projs.length === 0;
        const blockedBy = !roleHired ? "Needs a Product Manager first. Hire the starter team above." : noProject ? "Needs a project first." : undefined;
        push({ key, kind: "job", title: `Start the regular job: ${job.title}`, what: `Starts a ticket that reopens itself on a schedule and is given to ${job.owner === "product-manager" ? "the Product Manager" : job.owner === "ceo" ? "the CEO" : "the Senior Developer, or the CEO until one is hired"}${job.log ? `, and makes the wiki page "${job.log.title}"` : ""}.`, lines: [], status: "todo", canApply: !blockedBy, ...(blockedBy ? { blockedBy } : {}) });
      }

      // 6. The purpose's toggles that differ from its preset.
      // BOS-3941: the merge train is a server-wide switch a purpose doesn't drive, so it is never offered here as a row.
      const diffs = toggleChanges(togglesOf(c.toggles), presetToggles(c.purpose)).filter((d) => d.toggle !== "mergeTrain");
      for (const d of diffs) {
        push({ key: `toggle:${d.toggle}`, kind: "toggle", title: `${TOGGLE_INFO[d.toggle].label}: recommended ${toggleWords(d.to)}`, what: `Now ${toggleWords(d.from)}. ${TOGGLE_INFO[d.toggle].help} Apply sets it to ${toggleWords(d.to)}.`, lines: [], status: "todo", canApply: true });
      }

      // 7. Company rules that now repeat built-in guidance. Each row names the rule line it removes (BOS-3864), so
      // several such rows do not read as one repeated heading.
      const builtIn = builtInRulesFor(togglesOf(c.toggles)).filter((l) => l.startsWith("- "));
      for (const d of duplicateRuleLines(c.rules, builtIn)) {
        const key = ruleKey(d.line);
        push({ key, kind: "rule", title: duplicatedRuleTitle(d.line), what: "Built-in guidance every agent reads already says this. Remove takes the line out of your company rules; Undo puts it back.", lines: [d.line, `Built-in: ${d.builtIn.slice(2)}`], status: "todo", canApply: true });
      }
    }

    // An applied row whose own difference is gone still shows until it is undone.
    for (const [key, a] of Object.entries(applied)) {
      if (seen.has(key)) continue;
      // BOS-5137: a stored applied row for a toggle that no longer exists is ignored, left in storage with no migration.
      const kind = key.split(":")[0];
      if (kind === "toggle" && !PURPOSE_TOGGLES.includes(key.slice(key.indexOf(":") + 1) as PurposeToggle)) continue;
      const u = a.undo as { title?: string; lines?: string[]; what?: string };
      items.push({ key, kind: kind as RecommendedItem["kind"], title: u.title ?? key, what: u.what ?? "Applied from this list.", lines: u.lines ?? [], status: "applied", canApply: true });
    }
    return { purpose: c.purpose ?? null, items };
  }

  async function apply(companyId: string, key: string): Promise<void> {
    const current = await list(companyId);
    if (!current) throw new RecommendedError(404, "No such company.");
    const item = current.items.find((i) => i.key === key);
    if (!item) throw new RecommendedError(404, "That item is no longer on the list. Reload the page.");
    if (item.status === "applied") return;
    if (!item.canApply) throw new RecommendedError(409, item.blockedBy ?? "This can't be applied yet.");
    const applied = await readApplied(db, companyId);
    const save = async (undo: Undo) => {
      applied[key] = { at: new Date().toISOString(), undo: { ...undo, title: item.title, what: item.what, lines: item.lines } };
      await writeApplied(db, companyId, applied);
      await record(db, { companyId, kind: "settings", summary: `Owner applied from the recommended setup: ${item.title}` });
    };
    const kind = key.split(":")[0];
    const id = key.slice(key.indexOf(":") + 1);

    if (key === "team") {
      const [c] = await db.select({ policy: companies.reviewPolicy }).from(companies).where(eq(companies.id, companyId));
      const before = await db.select({ id: agents.id, paused: agents.paused }).from(agents).where(and(eq(agents.companyId, companyId), isNull(agents.retiredAt)));
      const roles = (await deps.setup.starterTeam(companyId))?.roles ?? [];
      const r = await deps.setup.hireStarterTeam(companyId, roles.map((x) => x.id), { starterJobs: false });
      if ("error" in r) throw new RecommendedError(r.error === "no_model" ? 409 : 400, r.error === "no_model" ? "Set what pays for the CEO first, so the starter team can run on the same account." : r.error === "no_purpose" ? "Pick the company's purpose first." : "The starter team could not be hired.");
      // BOS-4645: onHired is suppressed above so Apply makes no new jobs, but the weekly cock-ups review still moves to
      // the newly hired senior developer. Its previous holder is recorded so Undo can give it back.
      const cockUps = await deps.starterJobs.handOverCockUps(companyId).catch(() => null);
      const after = await db.select({ id: agents.id, paused: agents.paused }).from(agents).where(and(eq(agents.companyId, companyId), isNull(agents.retiredAt)));
      const known = new Set(before.map((a) => a.id));
      const wasPaused = new Set(before.filter((a) => a.paused).map((a) => a.id));
      await save({ hired: after.filter((a) => !known.has(a.id)).map((a) => a.id), started: after.filter((a) => wasPaused.has(a.id) && !a.paused).map((a) => a.id), policy: c?.policy ?? null, ...(cockUps ? { cockUps } : {}) });
    } else if (kind === "lines") {
      const [a] = await db.select({ template: agents.template, instructions: agents.instructions }).from(agents).where(and(eq(agents.id, id), eq(agents.companyId, companyId)));
      const tpl = templateById(a?.template);
      if (!a || !tpl) throw new RecommendedError(404, "That agent is not on the team.");
      const [c] = await db.select({ purpose: companies.purpose, toggles: companies.purposeToggles }).from(companies).where(eq(companies.id, companyId));
      const before = a.instructions ?? tpl.instructions;
      const lines = missingTemplateLines(tpl, before, !!c?.purpose && togglesOf(c.toggles).codeRules);
      if (!lines.length) return;
      await deps.agents.update(id, { instructions: withTemplateLines(before, lines) });
      await save({ lines });
    } else if (kind === "lessons") {
      const m = await missingLessons(companyId, id);
      if (!m || !m.missing.length) return;
      await editBriefBody(db, { companyId, projectId: id }, (body) => m.missing.reduce((b, l) => addLesson(b, l), body));
      await save({ lessons: m.missing });
    } else if (kind === "job") {
      const r = await deps.starterJobs.ensure(companyId, { only: [id as (typeof STARTER_JOBS)[number]["key"]] });
      if (!r.made.includes(id)) throw new RecommendedError(409, item.blockedBy ?? "The job could not be started yet.");
      const ticketId = (await deps.starterJobs.made(companyId)).get(id as (typeof STARTER_JOBS)[number]["key"]) ?? null;
      await save({ ticketId });
    } else if (kind === "toggle") {
      if (!PURPOSE_TOGGLES.includes(id as PurposeToggle)) throw new RecommendedError(400, "Unknown toggle.");
      const [c] = await db.select({ purpose: companies.purpose, toggles: companies.purposeToggles }).from(companies).where(eq(companies.id, companyId));
      if (!c?.purpose) throw new RecommendedError(409, "Pick the company's purpose first.");
      const t = id as PurposeToggle;
      const prev = togglesOf(c.toggles)[t];
      await db.update(companies).set({ purposeToggles: mergeToggles(c.toggles, { [t]: presetToggles(c.purpose)[t] }) }).where(eq(companies.id, companyId));
      await save({ toggle: t, prev });
    } else if (kind === "rule") {
      const rules = await getStandingRules(db, companyId);
      const lines = rules.text.split("\n");
      const hit = lines.findIndex((l) => l.trim() && ruleKey(l.trim()) === key);
      if (hit < 0) throw new RecommendedError(404, "That rule is no longer in the company rules.");
      const removed = lines[hit]!;
      const rest = lines.filter((_, i) => i !== hit);
      await setStandingRules(db, companyId, { text: rest.join("\n"), by: "the owner" });
      await save({ line: removed, index: hit });
    } else {
      throw new RecommendedError(409, "This item is not applied with a button.");
    }
  }

  async function undo(companyId: string, key: string): Promise<void> {
    const applied = await readApplied(db, companyId);
    const entry = applied[key];
    if (!entry) throw new RecommendedError(404, "That item has not been applied from this list.");
    const u = entry.undo as Record<string, unknown>;
    const kind = key.split(":")[0];
    const id = key.slice(key.indexOf(":") + 1);

    if (key === "team") {
      for (const agentId of (u.hired as string[] | undefined) ?? []) await deps.agents.retire(agentId).catch(() => undefined);
      for (const agentId of (u.started as string[] | undefined) ?? []) await db.update(agents).set({ paused: true }).where(and(eq(agents.id, agentId), eq(agents.companyId, companyId)));
      const [c] = await db.select({ policy: companies.reviewPolicy }).from(companies).where(eq(companies.id, companyId));
      const was = u.policy as { medium: { reviewer: string | null } } | null;
      const gone = new Set((u.hired as string[] | undefined) ?? []);
      if (c?.policy && gone.has((c.policy as { medium: { reviewer?: string | null } }).medium.reviewer ?? "")) await db.update(companies).set({ reviewPolicy: { ...c.policy, medium: { ...c.policy.medium, reviewer: was?.medium.reviewer ?? null } } as never }).where(eq(companies.id, companyId));
      // BOS-4645: retire() unassigned the weekly cock-ups review the Apply handed over; give it back to the CEO when
      // it is still unassigned or held by one of the retired hires.
      const handBack = u.cockUps as { ticketId?: string; from?: string } | undefined;
      if (handBack?.ticketId && handBack.from) {
        const [t] = await db.select({ assignee: tickets.assigneeAgentId }).from(tickets).where(and(eq(tickets.id, handBack.ticketId), eq(tickets.companyId, companyId)));
        if (t && (t.assignee === null || gone.has(t.assignee))) await db.update(tickets).set({ assigneeAgentId: handBack.from }).where(eq(tickets.id, handBack.ticketId));
      }
    } else if (kind === "lines") {
      const [a] = await db.select({ instructions: agents.instructions }).from(agents).where(and(eq(agents.id, id), eq(agents.companyId, companyId)));
      if (a) await deps.agents.update(id, { instructions: withoutTemplateLines(a.instructions, (u.lines as string[]) ?? []) });
    } else if (kind === "lessons") {
      await editBriefBody(db, { companyId, projectId: id }, (body) => ((u.lessons as string[]) ?? []).reduce((b, l) => removeLessonLine(b, l), body));
    } else if (kind === "job") {
      await deps.starterJobs.undo(companyId, id as (typeof STARTER_JOBS)[number]["key"], (u.ticketId as string | null) ?? null);
    } else if (kind === "toggle") {
      const [c] = await db.select({ toggles: companies.purposeToggles }).from(companies).where(eq(companies.id, companyId));
      await db.update(companies).set({ purposeToggles: mergeToggles(c?.toggles, { [u.toggle as PurposeToggle]: u.prev as boolean | string[] }) }).where(eq(companies.id, companyId));
    } else if (kind === "rule") {
      const rules = await getStandingRules(db, companyId);
      const lines = rules.text ? rules.text.split("\n") : [];
      if (!lines.some((l) => l.trim() === String(u.line).trim())) lines.splice(Math.min(Number(u.index) || 0, lines.length), 0, String(u.line));
      await setStandingRules(db, companyId, { text: lines.join("\n"), by: "the owner" });
    }
    delete applied[key];
    await writeApplied(db, companyId, applied);
    await record(db, { companyId, kind: "settings", summary: `Owner undid from the recommended setup: ${String(u.title ?? key)}` });
  }

  return { list, apply, undo };
}
