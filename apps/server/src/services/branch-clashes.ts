// Clash records (BOS-4470, BOS-4433 section 5 point 8). The trial merge (trial-clash.ts) tells which approved tickets
// ahead in the merge queue a held ticket's branch really clashes with. Each open clash of a pair is one row of
// branch_clashes: a repeat test that finds the same clash changes nothing, a clean test clears it, and a merge of either
// ticket clears every open row it is part of. Rows hold ticket ids and paths only (at most 20 of 240 characters each),
// never file contents.
//
// Size ceiling: rows cleared more than 90 days ago are deleted by a daily prune, and the CEO gets one card when the table
// is still over 10 MB after it (the github-calls.ts pattern, BOS-4245). An open clash ends when either ticket merges or
// leaves, so open rows are bounded by the open tickets: 10 MB is about 20,000 rows of 20 long paths, far above any day.
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { TRIAL_MERGE_FILES_MAX, TRIAL_MERGE_PATH_MAX } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { branchClashes, companies, decisions } from "../db/schema.js";
import type { AlertInput } from "./alert-ladder.js";

export const BRANCH_CLASHES_KEEP_DAYS = 90;
export const BRANCH_CLASHES_CEILING_BYTES = 10 * 1024 * 1024;

type Held = { id: string; companyId: string; projectId: string };

const capped = (files: string[]) => files.slice(0, TRIAL_MERGE_FILES_MAX).map((f) => f.slice(0, TRIAL_MERGE_PATH_MAX));

/**
 * Records one trial's answer for a held ticket: a clash with a ticket that has no open row adds one, a clash already open
 * is kept (its files brought up to date when they differ), and a ticket now tested clean has its open row cleared. Tickets the runner couldn't read are left as
 * they were (no answer is neither clean nor a clash). Never throws: the records are a log, not the hold.
 */
export async function recordClashes(db: Db, held: Held, answer: { clashes: Array<{ ticketId: string; files: string[] }>; clean: string[] }, at: Date): Promise<void> {
  try {
    const open = await db
      .select({ id: branchClashes.id, other: branchClashes.otherTicketId, files: branchClashes.files })
      .from(branchClashes)
      .where(and(eq(branchClashes.ticketId, held.id), isNull(branchClashes.clearedAt)));
    // Still clashing, but in other files now: the Board label reads this row, so it must name the same file as the notes.
    for (const o of open) {
      const files = capped(answer.clashes.find((c) => c.ticketId === o.other)?.files ?? []);
      if (files.length && files.join("\n") !== o.files.join("\n")) await db.update(branchClashes).set({ files }).where(eq(branchClashes.id, o.id));
    }
    const openFor = new Set(open.map((o) => o.other));
    const fresh = answer.clashes.filter((c) => !openFor.has(c.ticketId) && c.files.length);
    if (fresh.length)
      await db.insert(branchClashes).values(fresh.map((c) => ({ companyId: held.companyId, projectId: held.projectId, ticketId: held.id, otherTicketId: c.ticketId, files: capped(c.files), foundAt: at })));
    const cleared = open.filter((o) => answer.clean.includes(o.other)).map((o) => o.id);
    if (cleared.length) await db.update(branchClashes).set({ clearedAt: at }).where(inArray(branchClashes.id, cleared));
  } catch {
    /* a log only */
  }
}

/** A ticket merged or left the queue: every open clash it is part of, either side, is over. Never throws. */
export async function clearClashesOf(db: Db, ticketId: string, at: Date = new Date()): Promise<number> {
  try {
    const rows = await db
      .update(branchClashes)
      .set({ clearedAt: at })
      .where(and(isNull(branchClashes.clearedAt), or(eq(branchClashes.ticketId, ticketId), eq(branchClashes.otherTicketId, ticketId))))
      .returning({ id: branchClashes.id });
    return rows.length;
  } catch {
    return 0;
  }
}

/** The open clash of a held ticket with `otherId`, if one is recorded: its first file, for the Board label. */
export async function openClashFile(db: Db, ticketId: string, otherIds: string[]): Promise<{ otherId: string; file: string } | null> {
  if (!otherIds.length) return null;
  const rows = await db
    .select({ other: branchClashes.otherTicketId, files: branchClashes.files })
    .from(branchClashes)
    .where(and(eq(branchClashes.ticketId, ticketId), isNull(branchClashes.clearedAt), inArray(branchClashes.otherTicketId, otherIds)));
  for (const id of otherIds) {
    const r = rows.find((x) => x.other === id && x.files.length);
    if (r) return { otherId: id, file: r.files[0]! };
  }
  return null;
}

async function tableBytes(db: Db): Promise<number | null> {
  try {
    const r = (await db.execute(sql`select pg_total_relation_size('branch_clashes')::bigint as bytes`)) as unknown as { rows?: { bytes: string | number }[] } | { bytes: string | number }[];
    const rows = Array.isArray(r) ? r : (r.rows ?? []);
    return rows[0] ? Number(rows[0].bytes) : null;
  } catch {
    return null;
  }
}

/**
 * Daily clean-up: deletes rows cleared more than BRANCH_CLASHES_KEEP_DAYS ago, then measures the table and raises one CEO
 * card (kind branch_clashes_table_size) while it is over the ceiling and no such card is open.
 */
export async function pruneBranchClashes(
  db: Db,
  o: { now?: Date; days?: number; ceilingBytes?: number; tableBytes?: () => Promise<number | null>; alert?: (input: AlertInput) => Promise<unknown>; homeCompany?: () => Promise<string | null> } = {},
): Promise<{ deleted: number; bytes: number | null; alerted: boolean }> {
  const at = o.now ?? new Date();
  const days = o.days ?? BRANCH_CLASHES_KEEP_DAYS;
  const ceiling = o.ceilingBytes ?? BRANCH_CLASHES_CEILING_BYTES;
  const cutoff = new Date(at.getTime() - days * 86_400_000);
  const gone = await db
    .delete(branchClashes)
    .where(sql`${branchClashes.clearedAt} is not null and ${branchClashes.clearedAt} < ${cutoff.toISOString()}::timestamptz`)
    .returning({ id: branchClashes.id });
  const bytes = o.tableBytes ? await o.tableBytes() : await tableBytes(db);
  let alerted = false;
  if (bytes !== null && bytes > ceiling && o.alert) {
    let companyId = (await o.homeCompany?.().catch(() => null)) ?? null;
    if (!companyId) companyId = (await db.select({ id: companies.id }).from(companies).limit(1))[0]?.id ?? null;
    const [open] = companyId
      ? await db
          .select({ id: decisions.id })
          .from(decisions)
          .where(and(eq(decisions.companyId, companyId), eq(decisions.status, "open"), sql`${decisions.context}->'ladder'->>'kind' = 'branch_clashes_table_size'`))
          .limit(1)
      : [];
    if (companyId && !open) {
      const mb = (bytes / (1024 * 1024)).toFixed(1);
      const capMb = Math.round(ceiling / (1024 * 1024));
      const res = await o.alert({
        companyId,
        kind: "branch_clashes_table_size",
        from: "ceo",
        why: `branch_clashes passed its ${capMb} MB size ceiling`,
        dedupeKey: `branch-clashes-size:${companyId}:${at.toISOString().slice(0, 10)}`,
        question:
          `The trial-merge clash records (branch_clashes) are ${mb} MB after removing rows cleared more than ${days} days ago, above their ${capMb} MB ceiling (BOS-4470). ` +
          `Open clashes end when either ticket merges or leaves the merge queue, so this means clashes are not being cleared, or far more are found than expected. Open a ticket to find out which.`,
      });
      alerted = !!res;
    }
  }
  return { deleted: gone.length, bytes, alerted };
}
