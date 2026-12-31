// The project brief (R-brief): one wiki page per project, written by the CEO from the code, so
// agents read the section they need instead of exploring the whole codebase.
import { and, eq, isNull, ne, inArray, sql } from "drizzle-orm";
import { parseRepoUrl } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { agents, projects, runs, settings, tickets, wikiPages, wikiRevisions } from "../db/schema.js";
import { record } from "./activity.js";
import type { gitHostService } from "./git-hosts.js";
import type { workService } from "./work.js";
import { COMPANY_LESSONS_BODY, COMPANY_LESSONS_SLUG, COMPANY_LESSONS_TITLE, LESSONS_CAP, LESSONS_HEADING, WikiError, addLesson, displaceForeignCompanyLessonsRow, isCanonicalCompanyLessonsRow, lessonTooLongMessage, liveWikiPage, lessonsFrom, normalizeLesson, parseCompanyLessonEntries, removeLessonLine, replaceLessonLine, serialiseWrite, splitSections, withStarterLessons, type CompanyLessonEntry } from "./wiki.js";

// The lessons helpers and their decision answers live in wiki.ts beside the section parsing
// (the brief-write guard needs them there); re-exported so callers find them at the brief.
export {
  LESSONS_HEADING,
  LESSONS_CAP,
  LESSON_ADD,
  LESSON_EDIT,
  LESSON_DROP,
  LESSON_DONT_ADD,
  LESSON_REPLACE_PREFIX,
  LESSON_MAX,
  LESSON_SCOPE_PROJECT,
  LESSON_SCOPE_COMPANY,
  lessonLine,
  lessonsSection,
  lessonsFrom,
  addLesson,
  removeLessonLine,
  replaceLessonLine,
  normalizeLesson,
  lessonTooLongMessage,
  companyLessonsWriteProblem,
  parseCompanyLessonEntries,
} from "./wiki.js";

/** The address of the company's company-wide lessons row (BOS-3462); re-exported so callers share its one name. */
export { COMPANY_LESSONS_SLUG } from "./wiki.js";
export type { CompanyLessonEntry } from "./wiki.js";

// A stub brief keeps its parse-off first line ("unknown" is no hex commit), so the upkeep loop
// doesn't open refresh tickets for a page nobody has mapped yet.
const STUB_FIRST_LINE = "Describes commit unknown on unknown.";
export const BRIEF_HEADINGS = ["Objectives", "Architecture", "Code map", "Conventions", "Build and test", "Gotchas", "Glossary"];

/** The project's brief page row, or null when nobody has written it. */
export async function lessonsPageRow(db: Db, companyId: string, projectId: string) {
  const [p] = await db.select().from(wikiPages).where(and(eq(wikiPages.companyId, companyId), eq(wikiPages.slug, briefSlug(projectId))));
  return p ?? null;
}

/**
 * Puts an owner-approved lesson in the project's brief: writes the page when there isn't one,
 * swaps out the line the owner chose to replace, and keeps the old text as a revision. The
 * Lessons section is capped by the caller; this only writes.
 */
export async function writeLesson(db: Db, ctx: { companyId: string; projectId: string; projectName: string }, lesson: string, replaced?: string) {
  // Queued with every wiki write, so the version saved below always matches what the page held
  // before it (BOS-496).
  await serialiseWrite(async () => {
    const bodyOf = (body: string) => addLesson(replaced ? removeLessonLine(body, replaced) : body, lesson);
    const page = await lessonsPageRow(db, ctx.companyId, ctx.projectId);
    // The page change and its version are one transaction, so neither lands without the other (BOS-496).
    await db.transaction(async (tx) => {
      if (!page) {
        // A brief made by its first approved lesson starts with the starter lessons too (BOS-3259), like any new brief.
        const body = addLesson(withStarterLessons(STUB_FIRST_LINE), lesson);
        const [p] = await tx
          .insert(wikiPages)
          .values({ companyId: ctx.companyId, slug: briefSlug(ctx.projectId), folder: briefFolder(ctx.projectName), title: briefTitle(ctx.projectName), body })
          .returning();
        await tx.insert(wikiRevisions).values({ pageId: p!.id, title: p!.title, body });
        return;
      }
      const body = bodyOf(page.body);
      if (body !== page.body) {
        // A lesson the owner approved brings a deleted brief back (BOS-2197), rather than editing a page nobody can see.
        await tx.update(wikiPages).set({ body, updatedAt: new Date(), deletedAt: null, deletedByAgentId: null }).where(eq(wikiPages.id, page.id));
        await tx.insert(wikiRevisions).values({ pageId: page.id, title: page.title, body });
      }
    });
  });
}

/**
 * The row holding a company's company-wide lessons, or null when it has none yet (BOS-3462). Each entry carries
 * the date it was approved (BOS-3517); old plain-string entries take the row's last-change date. An ordinary page
 * a company already had at the reserved address is moved aside first (Dougal's review case).
 */
export async function companyLessonsRow(db: Db, companyId: string) {
  // Read the list as text and parse it here: a fresh connection hands a just-added jsonb array back unparsed
  // the first time a table is read, so a plain select can see it as absent (PGlite in the tests).
  const read = async () => {
    const [p] = await db
      .select({
        id: wikiPages.id,
        title: wikiPages.title,
        body: wikiPages.body,
        folder: wikiPages.folder,
        lessons: sql<string | null>`${wikiPages.companyLessons}::text`,
        updatedAt: wikiPages.updatedAt,
      })
      .from(wikiPages)
      .where(and(eq(wikiPages.companyId, companyId), eq(wikiPages.slug, COMPANY_LESSONS_SLUG), isNull(wikiPages.deletedAt)));
    return p ?? null;
  };
  let p = await read();
  if (p && !isCanonicalCompanyLessonsRow(p)) {
    await displaceForeignCompanyLessonsRow(db, companyId);
    p = await read();
  }
  if (!p) return null;
  const entries = parseCompanyLessonEntries(p.lessons, p.updatedAt.toISOString());
  return { id: p.id, entries, companyLessons: entries.map((e) => e.text) };
}

/** The company's company-wide lessons as entries with approval dates, for the owner's screen (BOS-3517). */
export async function companyLessonEntries(db: Db, companyId: string): Promise<CompanyLessonEntry[]> {
  return (await companyLessonsRow(db, companyId))?.entries ?? [];
}

/** The company's company-wide lessons, in the order they were added (BOS-3462). */
export async function companyLessons(db: Db, companyId: string) {
  return (await companyLessonsRow(db, companyId))?.companyLessons ?? [];
}

/**
 * Puts an approved company-wide lesson on the company once, so every project sees it (BOS-3462). The 20
 * cap is the caller's; `replaced` swaps out the line the owner chose to drop. Kept in the lessons row, not a
 * page, so two projects can't each hold a copy. Its own row, not a wiki revision: it is set only by a lesson card.
 */
export async function writeCompanyLesson(db: Db, companyId: string, lesson: string, replaced?: string, at: Date = new Date()) {
  await serialiseWrite(async () => {
    // BOS-3517 (Dougal's review case): an ordinary page already at the reserved address is moved aside, so the
    // lesson lands on Boss Man's own row and the company's text stays editable and deletable.
    await displaceForeignCompanyLessonsRow(db, companyId);
    // Include a binned row (one deleted before this row was reserved): reuse and restore it rather than letting
    // onConflictDoNothing lose the lesson while the feed says it was added (BOS-3462 review round 3).
    const [row] = await db
      .select({ id: wikiPages.id, deletedAt: wikiPages.deletedAt, lessons: sql<string | null>`${wikiPages.companyLessons}::text`, updatedAt: wikiPages.updatedAt })
      .from(wikiPages)
      .where(and(eq(wikiPages.companyId, companyId), eq(wikiPages.slug, COMPANY_LESSONS_SLUG)));
    const entry: CompanyLessonEntry = { text: lesson, approvedAt: at.toISOString() };
    if (!row) {
      await db.insert(wikiPages).values({ companyId, slug: COMPANY_LESSONS_SLUG, folder: "", title: COMPANY_LESSONS_TITLE, body: COMPANY_LESSONS_BODY, companyLessons: [entry] });
      return;
    }
    const before = parseCompanyLessonEntries(row.lessons, row.updatedAt.toISOString());
    const kept = replaced ? removeEntryByText(before, replaced) : before;
    // Keep every kept lesson's own approval date; the replacement (or new lesson) gets this one's date.
    const next = [...kept, entry];
    if (row.deletedAt || JSON.stringify(next) !== JSON.stringify(before)) {
      await db
        .update(wikiPages)
        .set({ companyLessons: next, ...(row.deletedAt ? { deletedAt: null, deletedByAgentId: null } : {}), updatedAt: new Date() })
        .where(eq(wikiPages.id, row.id));
    }
  });
}

/** Removes one company-wide lesson (first match) by the owner's Remove control, returning whether it was there (BOS-3517). */
export async function removeCompanyLesson(db: Db, companyId: string, lesson: string, by: "owner" | "workflow_check" = "owner"): Promise<boolean> {
  let removed = false;
  await serialiseWrite(async () => {
    const row = await companyLessonsRow(db, companyId);
    if (!row) return;
    const kept = removeEntryByText(row.entries, lesson);
    if (kept.length === row.entries.length) return;
    await db.update(wikiPages).set({ companyLessons: kept, updatedAt: new Date() }).where(eq(wikiPages.id, row.id));
    removed = true;
  });
  if (removed) await record(db, { companyId, kind: "lesson_outcome", summary: `Lessons, every project: removed "${lesson}" ${by === "owner" ? "by the owner." : "by the workflow check's Revert."}` });
  return removed;
}

function removeEntryByText(entries: CompanyLessonEntry[], lesson: string): CompanyLessonEntry[] {
  const i = entries.findIndex((e) => e.text === lesson);
  return i === -1 ? entries : [...entries.slice(0, i), ...entries.slice(i + 1)];
}

/**
 * Corrects the wording of one saved lesson in a project brief's Lessons section or in the company's
 * company-wide lessons (BOS-4651), leaving every other line as it was. CEO only: this is the one
 * path that changes the owner-approved section besides answering a lesson card. A project brief's
 * change is kept as a new page version.
 */
export async function editLesson(
  db: Db,
  input: { companyId: string; company?: boolean; projectId?: string; from: string; to: string; isCeo: boolean; agentId?: string | null; runId?: string | null },
) {
  if (!input.isCeo) throw new WikiError(403, "Only your company's CEO can correct a saved lesson.");
  if (!!input.company === !!input.projectId) throw new WikiError(400, "Say whether to correct a company-wide lesson or a project brief's lesson.");
  const from = input.from.trim();
  if (!from) throw new WikiError(400, "Give the wording of the lesson to correct, exactly as it is saved.");
  const tooLong = lessonTooLongMessage(input.to);
  if (tooLong) throw new WikiError(400, tooLong);
  const to = normalizeLesson(input.to);
  if (!to) throw new WikiError(400, "Give the corrected wording of the lesson.");
  if (to === from) throw new WikiError(400, "That is the same as the wording already saved; nothing was changed.");
  if (input.company) {
    await serialiseWrite(async () => {
      const row = await companyLessonsRow(db, input.companyId);
      if (!row) throw new WikiError(404, "This company has no saved company-wide lessons.");
      const i = row.entries.findIndex((e) => e.text === from);
      if (i === -1) throw new WikiError(404, "That lesson isn't among the company's saved company-wide lessons. Read them and pass the wording now saved as from.");
      const after = row.entries.map((e, idx) => (idx === i ? { ...e, text: to } : e));
      await db.update(wikiPages).set({ companyLessons: after, updatedAt: new Date() }).where(eq(wikiPages.id, row.id));
    });
    return { slug: COMPANY_LESSONS_SLUG, title: "Company-wide lessons", from, to, revisionId: null };
  }
  let result: { slug: string; title: string; from: string; to: string; revisionId: string } | undefined;
  await serialiseWrite(async () => {
    const page = await lessonsPageRow(db, input.companyId, input.projectId!);
    if (!page || page.deletedAt) throw new WikiError(404, "That project has no brief page with a Lessons section.");
    if (!lessonsFrom(page.body).includes(from)) throw new WikiError(404, "That lesson isn't in this project brief's saved lessons. Read the Lessons section and pass the wording now saved as from.");
    const body = replaceLessonLine(page.body, from, to);
    if (body === page.body) throw new WikiError(404, "That lesson isn't in this project brief's saved lessons. Read the Lessons section and pass the wording now saved as from.");
    await db.transaction(async (tx) => {
      await tx.update(wikiPages).set({ body, updatedAt: new Date(), updatedByAgentId: input.agentId ?? null }).where(eq(wikiPages.id, page.id));
      let ticketId: string | null = null;
      if (input.runId) {
        const [run] = await tx.select({ ticketId: runs.ticketId }).from(runs).where(and(eq(runs.id, input.runId), eq(runs.companyId, input.companyId)));
        ticketId = run?.ticketId ?? null;
      }
      const [rev] = await tx.insert(wikiRevisions).values({ pageId: page.id, title: page.title, body, agentId: input.agentId ?? null, runId: input.runId ?? null, ticketId }).returning({ id: wikiRevisions.id });
      result = { slug: page.slug, title: page.title, from, to, revisionId: rev!.id };
    });
  });
  return result!;
}

/**
 * Changes a project's existing brief through `edit` (BOS-3265: the checklist adds or takes out the starter lessons),
 * keeping the old text as a revision. Returns false when there is no live brief or nothing changed.
 */
export async function editBriefBody(db: Db, ctx: { companyId: string; projectId: string }, edit: (body: string) => string): Promise<boolean> {
  let changed = false;
  await serialiseWrite(async () => {
    const page = await lessonsPageRow(db, ctx.companyId, ctx.projectId);
    if (!page || page.deletedAt) return;
    const body = edit(page.body);
    if (body === page.body) return;
    await db.transaction(async (tx) => {
      await tx.update(wikiPages).set({ body, updatedAt: new Date() }).where(eq(wikiPages.id, page.id));
      await tx.insert(wikiRevisions).values({ pageId: page.id, title: page.title, body });
    });
    changed = true;
  });
  return changed;
}

/** Stable across renames: the page is found by project id, never by name. */
export const briefSlug = (projectId: string) => `brief-${projectId}`;
export const briefFolder = (name: string) => `Projects/${name}`;
export const briefTitle = (name: string) => `${name} — project brief`;

export const briefCommitLine = (sha: string, branch: string) => `Describes commit ${sha} on ${branch}.`;

/** Reads the page's first line back: "Describes commit abc123 on release/1.2." */
export function parseCommitLine(body: string) {
  const m = /^Describes commit ([0-9a-f]{7,40}) on ([\w./-]{1,100})\.\s*$/i.exec(body.split("\n", 1)[0] ?? "");
  return m ? { commit: m[1]!, branch: m[2]! } : null;
}

/** The project's brief page with what its first line says, or null when nobody has written it. */
export async function findBrief(db: Db, companyId: string, projectId: string) {
  const slug = briefSlug(projectId);
  const [p] = await db.select({ body: wikiPages.body, updatedAt: wikiPages.updatedAt }).from(wikiPages).where(and(eq(wikiPages.companyId, companyId), liveWikiPage, eq(wikiPages.slug, slug)));
  if (!p) return null;
  // The headings go into wake prompts and an agent wrote them, so they're capped.
  const headings = splitSections(p.body).filter((s) => s.level === 2).slice(0, 12).map((s) => s.heading.slice(0, 60));
  // BOS-3462: the company's company-wide lessons come with the brief, so every project's runs see them.
  const company = await companyLessons(db, companyId);
  return { slug, headings, updatedAt: p.updatedAt, ...(parseCommitLine(p.body) ?? { commit: null, branch: null }), ...(company.length ? { companyLessons: company } : {}) };
}

// shortcut: a brief ticket is one in this project whose title is one of these; an owner who
// renames it loses the dedupe, and a second click makes a second ticket. Upgrade to a column if that bites.
export const BRIEF_TITLES = ["Write the project brief", "Refresh the project brief"];

/** The project's brief ticket that is not done yet (a cancelled one is done), if any. */
export async function openBriefTicket(db: Db, projectId: string) {
  const [t] = await db.select().from(tickets).where(and(eq(tickets.projectId, projectId), inArray(tickets.title, BRIEF_TITLES), ne(tickets.systemState, "done"))).limit(1);
  return t ?? null;
}

/** The company's wiki maintainer, if it has one. */
export async function findWikiKeeper(db: Db, companyId: string) {
  const [keeper] = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, companyId), eq(agents.duty, "wiki"), isNull(agents.retiredAt)));
  return keeper ?? null;
}

export function briefTicketBody(p: { id: string; name: string; defaultBranch: string }, exists: boolean, extra?: string) {
  return [
    `${exists ? "Refresh" : "Write"} the project brief for "${p.name}": a short map of the codebase that other agents read instead of exploring the whole repository.`,
    "",
    "Read the repository first: the README and docs, the top-level layout, the entry points, and the build and test configuration. Then write one wiki page with the wiki tool (action write):",
    `- slug: ${briefSlug(p.id)}`,
    `- folder: ${briefFolder(p.name)}${exists ? " (only when the page doesn't exist yet; leave it out when updating)" : ""}`,
    `- title: ${briefTitle(p.name)}`,
    `- ticketId: this ticket's id`,
    "",
    `The first line of the body must be exactly: ${briefCommitLine("<sha>", p.defaultBranch)} Use the output of \`git rev-parse HEAD\` in your workspace for <sha> and the branch you read.`,
    `Then these sections, in this order, each as a level-2 heading: ${BRIEF_HEADINGS.map((h) => `## ${h}`).join(", ")}.`,
    "",
    "Keep each section short and factual, because agents read one section at a time. Say what you could not find out rather than guessing.",
    "If the page has a \"Lessons\" section, leave it exactly as it is: it holds owner-approved lessons from reviews, and the write is refused when it changes.",
    "",
    "This is a documentation task: the wiki page is its only output. Don't change, commit or push anything in the repository, tests included; read-only commands are fine. If something looks broken, such as failing tests, note it under Gotchas and tell the owner with notify_owner instead of fixing it here.",
    ...(extra ? ["", extra] : []),
  ].join("\n");
}

const REFRESH_EVERY_MS = 24 * 3_600_000;

/** Who writes or refreshes a brief: the wiki maintainer, else the CEO. */
async function briefAssignee(db: Db, companyId: string) {
  return (await findWikiKeeper(db, companyId)) ?? (await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, companyId), eq(agents.role, "ceo"), isNull(agents.retiredAt))))[0] ?? null;
}

const autoNoteKey = (projectId: string) => `brief-auto-note:${projectId}`;

/** Why the first brief was not started, for the project's Settings row; null once it was (or a brief exists). */
export async function autoBriefNote(db: Db, projectId: string) {
  const [row] = await db.select().from(settings).where(eq(settings.key, autoNoteKey(projectId)));
  return row ? String(row.value) : null;
}

async function setAutoNote(db: Db, projectId: string, note: string | null) {
  if (note === null) {
    await db.delete(settings).where(eq(settings.key, autoNoteKey(projectId)));
    return;
  }
  await db.insert(settings).values({ key: autoNoteKey(projectId), value: note }).onConflictDoUpdate({ target: settings.key, set: { value: note } });
}

/**
 * A project made after BOS-3467 with a supported repo and no brief: opens the first brief ticket, the one the
 * owner's button opens, once per project (a ticket the owner cancels is not opened again). When it can't, the
 * reason is kept for the project's Settings row and tried again on the next pass.
 */
async function startFirstBrief(
  db: Db,
  deps: { work: ReturnType<typeof workService>; gitToken: (companyId: string) => Promise<string | undefined>; log: (m: string) => void; now?: () => Date },
  p: typeof projects.$inferSelect,
) {
  const key = `brief-first:${p.id}`;
  const [done] = await db.select().from(settings).where(eq(settings.key, key));
  if (done) return;
  if (await openBriefTicket(db, p.id)) {
    await setAutoNote(db, p.id, null);
    return;
  }
  const why = (await deps.gitToken(p.companyId)) ? ((await briefAssignee(db, p.companyId)) ? null : "the company has no wiki maintainer or CEO to write it. Add one, and it starts by itself.") : "the company has no git token (GIT_TOKEN), so the code can't be read. Add one under Settings → Secrets (a GIT_TOKEN granted to this company), and it starts by itself.";
  if (why) {
    const note = `The first brief was not started: ${why}`;
    if ((await autoBriefNote(db, p.id)) !== note) {
      await setAutoNote(db, p.id, note);
      deps.log(`brief upkeep for project ${p.id}: ${note}`);
    }
    return;
  }
  const assignee = (await briefAssignee(db, p.companyId))!;
  await deps.work.createTicket(p.id, { title: BRIEF_TITLES[0]!, body: briefTicketBody(p, false), assigneeAgentId: assignee.id, noCode: true, createdBySystem: true });
  const value = (deps.now ?? (() => new Date()))().toISOString();
  await db.insert(settings).values({ key, value }).onConflictDoUpdate({ target: settings.key, set: { value } });
  await setAutoNote(db, p.id, null);
}

/**
 * One pass of the brief upkeep loop: for each project whose brief names a commit, asks the git host
 * where the default branch is now, and opens a refresh ticket when it moved (merges made outside
 * Boss Man included). Goes to the wiki maintainer, else the CEO. At most one a day per project.
 */
export async function refreshBriefs(
  db: Db,
  deps: { work: ReturnType<typeof workService>; gitHosts: Pick<ReturnType<typeof gitHostService>, "branchHead">; gitToken: (companyId: string) => Promise<string | undefined>; log: (m: string) => void; now?: () => Date },
) {
  const now = deps.now ?? (() => new Date());
  for (const p of await db.select().from(projects).where(isNull(projects.archivedAt))) {
    try {
      const a = p.repoUrl ? parseRepoUrl(p.repoUrl) : null;
      if (!a || (p.gitHost !== "github" && p.gitHost !== "gitea") || !p.gitApiBase) continue;
      const brief = await findBrief(db, p.companyId, p.id);
      if (!brief) {
        if (p.briefAuto) await startFirstBrief(db, deps, p);
        continue;
      }
      await setAutoNote(db, p.id, null);
      if (!brief.commit || (await openBriefTicket(db, p.id))) continue;
      const key = `brief-refresh:${p.id}`;
      const [last] = await db.select().from(settings).where(eq(settings.key, key));
      if (last && now().getTime() - new Date(String(last.value)).getTime() < REFRESH_EVERY_MS) continue;
      const token = await deps.gitToken(p.companyId);
      if (!token) throw new Error("the company has no GIT_TOKEN");
      const head = await deps.gitHosts.branchHead({ kind: p.gitHost, apiBase: p.gitApiBase, owner: a.owner, repo: a.repo, companyId: p.companyId, projectId: p.id, tokenName: "GIT_TOKEN" }, token, p.defaultBranch);
      if (head.toLowerCase().startsWith(brief.commit.toLowerCase())) continue;
      const assignee = await briefAssignee(db, p.companyId);
      if (!assignee) throw new Error("the company has no wiki maintainer or CEO");
      const extra = `${p.defaultBranch} moved from ${brief.commit} to ${head}. Run \`git log --oneline ${brief.commit}..${head}\` and \`git diff --stat ${brief.commit}..${head}\` in your workspace, and update only the sections those changes affect. Then set the first line to the new commit. If nothing relevant changed, only update the first line.`;
      await deps.work.createTicket(p.id, { title: BRIEF_TITLES[1]!, body: briefTicketBody(p, true, extra), assigneeAgentId: assignee.id, noCode: true, createdBySystem: true });
      const value = now().toISOString();
      await db.insert(settings).values({ key, value }).onConflictDoUpdate({ target: settings.key, set: { value } });
    } catch (err) {
      deps.log(`brief upkeep for project ${p.id}: ${(err as Error).message}`);
    }
  }
}

/** The brief's Lessons section as numbered lines, for the CEO to judge a new lesson against (BOS-105). */
export async function lessonsForCeo(db: Db, companyId: string, projectId: string) {
  const page = await lessonsPageRow(db, companyId, projectId);
  const lines = page ? lessonsFrom(page.body) : [];
  const shared = await companyLessons(db, companyId);
  // BOS-3462: the CEO judges a new lesson against the company's lessons too, so it doesn't add one twice.
  return `Current Lessons section (${lines.length} of ${LESSONS_CAP}):\n${lines.length ? lines.map((l, i) => `${i + 1}. ${l}`).join("\n") : "(empty)"}${shared.length ? `\n\nCompany-wide lessons, already on every project (${shared.length} of ${LESSONS_CAP}):\n${shared.map((l, i) => `${i + 1}. ${l}`).join("\n")}` : ""}`;
}
