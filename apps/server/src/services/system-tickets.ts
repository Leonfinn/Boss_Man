// BOS-4987: a ticket Boss Man opens by itself (a project brief, a scanner finding, a CI alert) is not a task the
// owner wrote. The setup checklist's "Write a first ticket" item asks for the ticket's id here so it can leave
// Boss Man's own tickets out. Kept as a settings marker, like the starter jobs, so it needs no migration.
import { like } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { settings } from "../db/schema.js";

const PREFIX = "system-ticket";
const keyOf = (companyId: string, ticketId: string) => `${PREFIX}:${companyId}:${ticketId}`;

export async function markSystemTicket(db: Db, companyId: string, ticketId: string): Promise<void> {
  await db.insert(settings).values({ key: keyOf(companyId, ticketId), value: true }).onConflictDoNothing();
}

/** The ids of the tickets Boss Man opened by itself for this company. */
export async function systemTicketIds(db: Db, companyId: string): Promise<string[]> {
  const prefix = `${PREFIX}:${companyId}:`;
  const rows = await db.select({ key: settings.key }).from(settings).where(like(settings.key, `${prefix}%`));
  return rows.map((r) => r.key.slice(prefix.length));
}
