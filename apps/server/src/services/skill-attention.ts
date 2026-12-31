// BOS-3614: the CEO is told by Boss Man when a library skill needs attention, and fixes what it can.
// One open ticket per company lists every skill whose state needs a look: no instructions, a newer
// upstream version, a source fetch that failed, nobody has it, or it needs an outside account. The
// ticket is updated in place as skills change, a recovered skill drops off, and it closes when the
// list is empty. The CEO is woken only when the ticket is opened, never again while it is open.
// Event-driven from skill saves/imports/holder changes, the existing newer-version check, and a
// one-time scan on first start after go-live for rows that were already broken.
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { untrusted } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { agentSkills, agents, companies, projects, settings, skills, tickets } from "../db/schema.js";
import { hashFiles } from "./skill-files.js";
import { isUpstreamRateLimited, noInstructionsReason, oneLineText, safeSourceRef, safeSourceUrl, skillInstructions, skillNeeds, type SkillFile, type UpstreamResult } from "./skills.js";

export type SkillAttentionKind = "no-instructions" | "newer" | "fetch-failed" | "nobody" | "outside-account";
export type SkillAttentionState = { kind: SkillAttentionKind; detail: string; /** What has to change before a settled entry is listed again. */ mark?: string };
export type SkillAttentionEntry = { id: string; name: string; sourceUrl: string | null; sourceRef: string | null; states: SkillAttentionState[] };

/** The words for each state, the same in the ticket and in any reading of it. */
export const SKILL_ATTENTION_LABEL: Record<SkillAttentionKind, string> = {
  "no-instructions": "No instructions",
  newer: "Newer version available",
  "fetch-failed": "Last fetch failed",
  nobody: "Nobody has it",
  "outside-account": "Needs an outside account",
};

export type SkillAttentionPatch = {
  title?: string;
  body?: string;
  state?: "done";
  outcome?: "completed" | "cancelled";
  stateNote?: string;
};

export type SkillAttentionDeps = {
  /** work.createTicket: assigning the CEO is what wakes them once, through the normal assigned wake. */
  createTicket: (projectId: string, input: { title: string; body: string; assigneeAgentId: string | null; state?: "ready"; risk?: "low"; size?: 1 | 2 | 3 | 5 | 8; noCode?: boolean; createdBySystem?: boolean; overLimit?: boolean }) => Promise<{ id: string }>;
  updateTicket: (ticketId: string, patch: SkillAttentionPatch) => Promise<unknown>;
  now?: () => Date;
  log?: (message: string) => void;
};

type StoredUpstream = { sourceUrl: string; sourceRef: string; result: UpstreamResult };
type Stored = { ticketId: string | null; signature: string; listed: string[]; listedKeys: string[]; settled: Record<string, true>; upstream: Record<string, StoredUpstream>; upstreamCheckedAt: number | null };
const KEY = (companyId: string) => `skills_attention:${companyId}`;
/** The one-time first-start scan is recorded once in settings, so restarts never repeat it. */
export const SKILL_ATTENTION_SCAN_KEY = "skills_attention_scan:bos-3614";

/** Outside text made safe for a one-line ticket value: printable, one line, capped, and any link scrubbed to https with no query. */
function safeDetail(raw: string): string {
  const flat = oneLineText(raw, 800);
  const scrubbed = flat.replace(/https?:\/\/[^\s]+/gi, (m) => {
    const safe = safeSourceUrl(m.replace(/[.,;:)]+$/, ""));
    return safe ?? "[link removed]";
  });
  return oneLineText(scrubbed, 500);
}

/** Why one skill needs attention, from the same checks the Skills page uses, plus the outside-account hint. */
export function skillAttentionStates(row: { name: string; files: SkillFile[]; source?: string }, holders: number, upstream?: UpstreamResult): SkillAttentionState[] {
  const out: SkillAttentionState[] = [];
  const ins = skillInstructions(row.files);
  if (ins.empty) {
    const detail = ins.unreadable ? "its SKILL.md is not readable text" : (noInstructionsReason(row.files, `${row.name}/SKILL.md`) ?? "its SKILL.md has no instructions after the frontmatter");
    out.push({ kind: "no-instructions", detail: safeDetail(detail) });
  }
  if (upstream?.status === "newer") out.push({ kind: "newer", detail: safeDetail(`a newer commit at ${upstream.commit.slice(0, 12)}${upstream.date ? ` (${upstream.date.slice(0, 10)})` : ""}`), mark: upstream.commit });
  if (upstream?.status === "error" && !isUpstreamRateLimited(upstream)) out.push({ kind: "fetch-failed", detail: safeDetail(upstream.reason), mark: upstream.code !== undefined ? `error:${upstream.code}` : "fetch-failed" });
  // Built-ins are Boss Man's own and cannot be removed or given to a role that doesn't take them, so a company
  // without every template role must never get a permanent "Nobody has it" ticket for them.
  if (row.source !== "builtin") {
    if (holders === 0) out.push({ kind: "nobody", detail: "no agent has this skill" });
    const accounts = skillNeeds(row.files).accounts;
    if (accounts.length) out.push({ kind: "outside-account", detail: safeDetail(`it names ${accounts.join(", ")}`), mark: `${accounts.join(",")}|${hashFiles(row.files).bundleHash}` });
  }
  return out;
}

const titleOf = (count: number) => `Skills need attention: ${count} in the library`.slice(0, 200);

/** One inline untrusted block for an outside value, so a newline in it cannot forge a heading in the ticket. */
const untrustedValue = (text: string) => untrusted("skill library", text).replace(/\s*\n\s*/g, " ");

/** The CEO ticket's full text: the affected skills with their recorded sources, and what to do for each state. */
export function attentionTicketBody(entries: SkillAttentionEntry[]): string {
  const lines: string[] = [
    `Boss Man opened this ticket automatically because ${entries.length === 1 ? "a library skill needs" : "library skills need"} attention. It keeps this one ticket up to date as skills change, adds or removes skills below, and closes it once none need attention. You are not woken again while it is open, so read the list when you work this ticket.`,
    "",
    `## Skills that need attention (${entries.length})`,
  ];
  for (const e of entries) {
    lines.push(`- ${untrustedValue(oneLineText(e.name, 80))} — ${e.states.map((s) => SKILL_ATTENTION_LABEL[s.kind]).join("; ")}`);
    const url = safeSourceUrl(e.sourceUrl);
    const ref = safeSourceRef(e.sourceRef);
    const source = url ? `${url}${ref ? ` (commit ${ref})` : ""}` : "none recorded";
    lines.push(`  Recorded source: ${untrustedValue(source)}`);
    for (const s of e.states) lines.push(`  - ${SKILL_ATTENTION_LABEL[s.kind]}: ${untrustedValue(oneLineText(s.detail, 500))}.`);
  }
  lines.push(
    "",
    "## What to do for each state",
    "- **No instructions** (the SKILL.md has no text after the frontmatter, or is unreadable, so it does nothing when loaded): re-propose the skill with the skills tool, action propose, from the recorded source in this ticket: pass its URL and name the skill if the link holds several. Skills propose with the pinned URL. If no source is recorded, ask the company's researcher to find the upstream source first. Security review and the owner's decision still apply.",
    "- **Newer version available**: read what changed at the recorded source. Propose an update only if the change is worth adopting, with the skills tool, action propose, using the pinned URL. Security review and the owner's decision still apply. If it is not worth it, say so on this ticket and close it once the rest are handled.",
    "- **Last fetch failed**: check the recorded source link and the company's git access (Settings → Secrets, a GIT_TOKEN that can read it). If the link moved or is gone, find the new source or ask the company's researcher to find one. A temporary GitHub problem recovers by itself at the next check.",
    "- **Nobody has it**: give the skill to the agents whose work needs it (skills give), or, if it should not stay, ask the owner to remove it. Removing a skill is the owner's decision.",
    "- **Needs an outside account or key**: ask the owner once, on one decision card, whether they want the skill and have the account it needs. Do not set up the account or key yourself. Once you have asked, close this ticket when the rest are handled.",
    "",
    "The owner only gets the cards the normal flow already raises (security-reviewed proposals and removals). Do not raise extra owner cards for this ticket.",
    "Boss Man closes this ticket by itself once every listed skill is healthy again. If you have settled an entry (asked the owner once, or judged an update not worth it), close the ticket: Boss Man remembers those entries and leaves them out until that skill or its source changes.",
  );
  return lines.join("\n");
}

const upstreamState = (r: UpstreamResult | undefined) => (!r ? "none" : r.status === "newer" ? `newer:${r.commit}:${r.date ?? ""}` : r.status === "error" ? (isUpstreamRateLimited(r) ? "rate-limited" : `error:${r.code ?? ""}:${r.reason}`) : r.status);
/** Whether the newer-version/fetch check moved a skill into or out of a needs-attention state. */
export const upstreamAttentionChanged = (prev: UpstreamResult | undefined, next: UpstreamResult | undefined) => upstreamState(prev) !== upstreamState(next);

const stateKey = (skillId: string, s: SkillAttentionState) => JSON.stringify([skillId, s.kind, s.mark ?? s.detail]);

/** Reads the stored bookkeeping, dropping any old upstream-entry shape (the next check fills it again). */
function parseStoredUpstream(v: unknown): Record<string, StoredUpstream> {
  const out: Record<string, StoredUpstream> = {};
  if (!v || typeof v !== "object") return out;
  for (const [id, x] of Object.entries(v as Record<string, unknown>)) {
    if (!x || typeof x !== "object") continue;
    const e = x as Partial<StoredUpstream> & Partial<UpstreamResult>;
    if (typeof e.sourceUrl === "string" && typeof e.sourceRef === "string" && e.result && typeof e.result === "object") out[id] = { sourceUrl: e.sourceUrl, sourceRef: e.sourceRef, result: e.result as UpstreamResult };
  }
  return out;
}

export function skillAttentionService(db: Db, deps: SkillAttentionDeps) {
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? (() => undefined);
  // shortcut: in-process lock chain; lost on restart, harmless because every refresh recomputes the ticket from the database and is idempotent.
  const tails = new Map<string, Promise<unknown>>();
  function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = tails.get(key) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    tails.set(key, tail);
    return run.finally(() => {
      if (tails.get(key) === tail) tails.delete(key);
    });
  }

  async function readStored(companyId: string): Promise<Stored> {
    const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, KEY(companyId)));
    const v = (row?.value ?? null) as Partial<Stored> | null;
    const settled: Record<string, true> = {};
    if (v?.settled && typeof v.settled === "object") for (const [k, on] of Object.entries(v.settled as Record<string, unknown>)) if (on === true) settled[k] = true;
    return {
      ticketId: typeof v?.ticketId === "string" ? v.ticketId : null,
      signature: typeof v?.signature === "string" ? v.signature : "",
      listed: Array.isArray(v?.listed) ? v.listed.filter((x): x is string => typeof x === "string") : [],
      listedKeys: Array.isArray(v?.listedKeys) ? v.listedKeys.filter((x): x is string => typeof x === "string") : [],
      settled,
      upstream: parseStoredUpstream(v?.upstream),
      upstreamCheckedAt: typeof v?.upstreamCheckedAt === "number" && Number.isFinite(v.upstreamCheckedAt) ? v.upstreamCheckedAt : null,
    };
  }

  async function writeStored(companyId: string, s: Stored) {
    await db
      .insert(settings)
      .values({ key: KEY(companyId), value: s })
      .onConflictDoUpdate({ target: settings.key, set: { value: s } });
  }

  async function openTicket(companyId: string, ticketId: string | null) {
    if (!ticketId) return null;
    const [t] = await db.select({ id: tickets.id, systemState: tickets.systemState }).from(tickets).where(and(eq(tickets.id, ticketId), eq(tickets.companyId, companyId)));
    return t && t.systemState !== "done" ? t : null;
  }

  async function currentEntries(companyId: string, stored: Stored, upstreamOpt?: Record<string, UpstreamResult>): Promise<{ entries: SkillAttentionEntry[]; upstream: Record<string, StoredUpstream> }> {
    const rows = await db.select({ id: skills.id, name: skills.name, source: skills.source, sourceUrl: skills.sourceUrl, sourceRef: skills.sourceRef, files: skills.files }).from(skills).where(eq(skills.companyId, companyId)).orderBy(asc(skills.name));
    const ids = rows.map((r) => r.id);
    const held = ids.length
      ? await db.select({ skillId: agentSkills.skillId }).from(agentSkills).innerJoin(agents, eq(agents.id, agentSkills.agentId)).where(and(inArray(agentSkills.skillId, ids), isNull(agents.retiredAt)))
      : [];
    const heldCount = new Map<string, number>();
    for (const h of held) heldCount.set(h.skillId, (heldCount.get(h.skillId) ?? 0) + 1);
    // Keep the last known upstream answers for linked skills (so a save refresh does not forget a newer
    // version or a failed fetch); a fresh check result replaces them, and an entry for an old pinned
    // source or an old commit is dropped so a skill updated in place stops showing a stale answer.
    const upstream: Record<string, StoredUpstream> = {};
    for (const r of rows) {
      if (r.source !== "link" || !r.sourceUrl || !r.sourceRef) continue;
      const fresh = upstreamOpt && Object.hasOwn(upstreamOpt, r.id) ? upstreamOpt[r.id] : undefined;
      // A temporary rate limit is not an answer about the skill: fall through and keep the last known answer.
      if (fresh && !isUpstreamRateLimited(fresh)) {
        if (fresh.status === "newer" || fresh.status === "error") upstream[r.id] = { sourceUrl: r.sourceUrl, sourceRef: r.sourceRef, result: fresh };
        continue;
      }
      const prev = stored.upstream[r.id];
      if (!prev || prev.sourceUrl !== r.sourceUrl || prev.sourceRef !== r.sourceRef) continue;
      if (prev.result.status === "newer" && prev.result.commit === r.sourceRef) continue;
      if ((prev.result.status === "newer" || prev.result.status === "error") && !isUpstreamRateLimited(prev.result)) upstream[r.id] = prev;
    }
    const entries: SkillAttentionEntry[] = [];
    for (const r of rows) {
      const states = skillAttentionStates(r, heldCount.get(r.id) ?? 0, upstream[r.id]?.result);
      if (!states.length) continue;
      entries.push({ id: r.id, name: r.name, sourceUrl: r.sourceUrl ?? null, sourceRef: r.sourceRef ?? null, states });
    }
    return { entries, upstream };
  }

  async function refreshLocked(companyId: string, opts: { upstream?: Record<string, UpstreamResult> } = {}) {
    const stored = await readStored(companyId);
    const open = await openTicket(companyId, stored.ticketId);
    const settled: Record<string, true> = { ...stored.settled };
    let settledChanged = false;
    // The tracked ticket was closed (by the CEO or the owner): remember the entries it listed as settled, so
    // an outside-account or declined newer version does not reopen a ticket and wake them again until it changes.
    if (stored.ticketId && !open && stored.listedKeys.length) {
      for (const k of stored.listedKeys) settled[k] = true;
      settledChanged = true;
    }
    const base = await currentEntries(companyId, stored, opts.upstream);
    const upstream = base.upstream;
    // Keep settled marks only while their state is still active: a recovered skill that breaks again is listed
    // afresh, and old commits or deleted skills do not grow the stored bookkeeping forever.
    const activeKeys = new Set(base.entries.flatMap((e) => e.states.map((s) => stateKey(e.id, s))));
    for (const k of Object.keys(settled)) {
      if (!activeKeys.has(k)) {
        delete settled[k];
        settledChanged = true;
      }
    }
    const entries = base.entries
      .map((e) => ({ ...e, states: e.states.filter((s) => !settled[stateKey(e.id, s)]) }))
      .filter((e) => e.states.length);
    const signature = JSON.stringify(entries);
    const listed = entries.map((e) => e.id);
    const listedKeys = entries.flatMap((e) => e.states.map((s) => stateKey(e.id, s)));
    const sameUpstream = JSON.stringify(stored.upstream) === JSON.stringify(upstream);
    const sameSettled = JSON.stringify(stored.settled) === JSON.stringify(settled);

    if (!entries.length) {
      let closed = false;
      if (open) {
        await deps.updateTicket(open.id, { state: "done", outcome: "completed", stateNote: "Closed by Boss Man: no library skill needs attention any more." });
        closed = true;
      }
      if (stored.ticketId !== null || stored.listed.length || stored.listedKeys.length || stored.signature || !sameUpstream || !sameSettled || settledChanged) {
        await writeStored(companyId, { ticketId: null, signature: "", listed: [], listedKeys: [], settled, upstream, upstreamCheckedAt: stored.upstreamCheckedAt });
      }
      return { opened: false, updated: false, closed, entries: 0 };
    }

    const title = titleOf(entries.length);
    const body = attentionTicketBody(entries);
    if (open && stored.signature === signature && stored.listed.join(",") === listed.join(",")) {
      // Nothing about the list changed; keep any fresher upstream answers for a later refresh.
      if (!sameUpstream || !sameSettled || stored.ticketId !== open.id) await writeStored(companyId, { ticketId: open.id, signature, listed, listedKeys, settled, upstream, upstreamCheckedAt: stored.upstreamCheckedAt });
      return { opened: false, updated: false, closed: false, entries: entries.length };
    }
    if (open) {
      await deps.updateTicket(open.id, { title, body });
      await writeStored(companyId, { ticketId: open.id, signature, listed, listedKeys, settled, upstream, upstreamCheckedAt: stored.upstreamCheckedAt });
      return { opened: false, updated: true, closed: false, entries: entries.length };
    }

    const [ceo] = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, companyId), eq(agents.role, "ceo"), isNull(agents.retiredAt))).orderBy(asc(agents.createdAt));
    if (!ceo) {
      log(`skills need attention: company ${companyId} has no live CEO, so no ticket was opened`);
      return { opened: false, updated: false, closed: false, entries: entries.length };
    }
    const [project] = await db.select({ id: projects.id }).from(projects).where(and(eq(projects.companyId, companyId), isNull(projects.archivedAt))).orderBy(asc(projects.createdAt));
    if (!project) {
      log(`skills need attention: company ${companyId} has no open project to hold the CEO ticket`);
      return { opened: false, updated: false, closed: false, entries: entries.length };
    }
    const made = await deps.createTicket(project.id, { title, body, assigneeAgentId: ceo.id, state: "ready", risk: "low", size: 1, noCode: true, overLimit: true });
    await writeStored(companyId, { ticketId: made.id, signature, listed, listedKeys, settled, upstream, upstreamCheckedAt: stored.upstreamCheckedAt });
    return { opened: true, updated: false, closed: false, entries: entries.length, ticketId: made.id };
  }

  return {
    /** Recomputes a company's needs-attention list and opens, updates or closes its one CEO ticket. */
    refresh(companyId: string, opts: { upstream?: Record<string, UpstreamResult> } = {}) {
      return withLock(companyId, () => refreshLocked(companyId, opts));
    },

    /** When this company's linked skills were last checked upstream (epoch ms), persisted across restarts. */
    async upstreamCheckedAt(companyId: string): Promise<number | null> {
      return (await readStored(companyId)).upstreamCheckedAt;
    },

    /** Records that a full upstream pass was attempted without hitting GitHub's rate limit. */
    markUpstreamChecked(companyId: string) {
      return withLock(companyId, async () => {
        const stored = await readStored(companyId);
        await writeStored(companyId, { ...stored, upstreamCheckedAt: now().getTime() });
      });
    },

    /**
     * On the first start after go-live (once, recorded in settings), scans every company's library so
     * skills already broken before this shipped (for example body-less rows) are reported too. A
     * failure on one company is logged and leaves the guard unset for the next start.
     */
    async scanOnce(): Promise<{ skipped: boolean; companies: number; failed: number }> {
      const [done] = await db.select({ key: settings.key }).from(settings).where(eq(settings.key, SKILL_ATTENTION_SCAN_KEY));
      if (done) return { skipped: true, companies: 0, failed: 0 };
      const rows = await db.select({ id: companies.id }).from(companies);
      let failed = 0;
      for (const c of rows) {
        try {
          await withLock(c.id, () => refreshLocked(c.id));
        } catch (e) {
          failed++;
          log(`skills needs-attention scan failed for company ${c.id}: ${(e as Error).message}`);
        }
      }
      if (!failed) await db.insert(settings).values({ key: SKILL_ATTENTION_SCAN_KEY, value: { at: now().toISOString(), companies: rows.length } }).onConflictDoNothing();
      return { skipped: false, companies: rows.length, failed };
    },
  };
}

export type SkillAttentionService = ReturnType<typeof skillAttentionService>;
