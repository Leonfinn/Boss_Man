// BOS-4987: a ticket Boss Man opens by itself (a project brief, a scanner finding, a CI alert) is not a task the
// owner wrote. It gets a settings marker here, and the setup checklist's "Write a first ticket" item (setup.ts)
// leaves out every ticket that has one. A settings marker, like the starter jobs, so it needs no migration.
import type { Db } from "../db/client.js";
import { settings } from "../db/schema.js";

const PREFIX = "system-ticket";
const keyOf = (companyId: string, ticketId: string) => `${PREFIX}:${companyId}:${ticketId}`;

export async function markSystemTicket(db: Db, companyId: string, ticketId: string): Promise<void> {
  await db.insert(settings).values({ key: keyOf(companyId, ticketId), value: true }).onConflictDoNothing();
}
