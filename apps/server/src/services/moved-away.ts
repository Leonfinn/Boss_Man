// BOS-4041: a copy that was moved away from refuses to lead.
//
// The "one in charge" lock lives inside each database (leader.ts), so a copy of Boss Man started on the old host,
// with its own old database, would lead its own data: run the scheduler, remake runners, resume approved merges and
// use the stored credentials. It cannot see the new host, so the move guide (docs/21-move-to-new-host.md) marks the
// OLD database as moved away, right after the final backup. The mark is a row in `settings`:
//
//   key "moved_away", value { systemIdentifier, markedAt }
//
// `systemIdentifier` is the Postgres cluster's own id (pg_control_system()), made when the cluster was created.
// The new host's database is a fresh cluster loaded from a dump, so it has another id: a mark that travelled into the
// backup (the owner took the dump after marking) names the old cluster and does not stop the new copy. The old copy
// still sees its own id and refuses to lead.
//
// Anything that goes wrong reading the mark (an old schema without the table, a database user that may not call
// pg_control_system) is "not marked": this guard must never stop a healthy single server from leading.

/** The `settings` key the move guide writes and the leader reads. */
export const MOVED_AWAY_KEY = "moved_away";

/** The one thing the guard needs from the lock connection. */
export type Queryable = { query<R = unknown>(text: string, values?: unknown[]): Promise<{ rows: R[] }> };

export type MovedAwayMark = { systemIdentifier: string; markedAt: string | null };

/** This database cluster's own id. Throws when the database user may not read it. */
export async function databaseIdentifier(c: Queryable): Promise<string> {
  const r = await c.query<{ id: string }>("select system_identifier::text as id from pg_control_system()");
  const id = r.rows[0]?.id;
  if (!id) throw new Error("pg_control_system() returned no system identifier");
  return id;
}

/** The mark stored in this database, or null when there is none (or it is not the shape this code writes). */
export async function readMovedAwayMark(c: Queryable): Promise<MovedAwayMark | null> {
  const r = await c.query<{ value: unknown }>("select value from settings where key = $1", [MOVED_AWAY_KEY]);
  const v = r.rows[0]?.value;
  if (!v || typeof v !== "object") return null;
  const { systemIdentifier, markedAt } = v as Record<string, unknown>;
  if (typeof systemIdentifier !== "string" || !systemIdentifier) return null;
  return { systemIdentifier, markedAt: typeof markedAt === "string" ? markedAt : null };
}

/** Why this copy must not lead, in plain words; null when it may. The leader calls this before each attempt on the lock. */
export async function movedAwayReason(c: Queryable): Promise<string | null> {
  const mark = await readMovedAwayMark(c);
  if (!mark) return null;
  if (mark.systemIdentifier !== (await databaseIdentifier(c))) return null; // written in another cluster: this one is the restored copy
  const when = mark.markedAt ? ` on ${mark.markedAt.slice(0, 10)}` : "";
  // Shown as it stands on Settings → Server and runner (first letter capitalised): plain words, then how to lift it.
  return `this copy was moved away${when} and stays on standby on purpose, so no agents, merges or runners start from it. Only if you are rolling the move back to this machine: run the "Clearing the mark" command in the move guide (docs/21-move-to-new-host.md) on this machine`;
}
