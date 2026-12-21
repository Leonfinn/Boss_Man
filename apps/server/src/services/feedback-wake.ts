// BOS-4261: a feedback note saved into the inbox wakes whoever triages it (the company's Support
// agent, or the CEO when the company has none). One wake per note arrival; notes arriving close
// together share one wake (scheduler.ts, via the reason's batch window), naming every note id.
import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { agents } from "../db/schema.js";
import { currentAgents } from "./agents.js";

/** Wake reason for a new feedback note handed to Support (wake-classes.ts). */
export const FEEDBACK_NOTE_REASON = "feedback note";

export type FeedbackWakeAgent = { id: string; name: string; template: string | null; role: string; paused: boolean };

/** The company's Support agent: by template or name, active and not paused; null when the company has none. */
export async function supportAgentFor(db: Db, companyId: string): Promise<FeedbackWakeAgent | null> {
  const team = await db.select({ id: agents.id, name: agents.name, template: agents.template, role: agents.role, paused: agents.paused }).from(agents).where(and(eq(agents.companyId, companyId), currentAgents()));
  return team.find((a) => !a.paused && a.template === "support") ?? team.find((a) => !a.paused && /^support\b/i.test(a.name)) ?? null;
}

/** The company's CEO, for the fallback when it has no Support agent. */
export async function ceoAgentFor(db: Db, companyId: string): Promise<{ id: string } | null> {
  return (await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, companyId), eq(agents.role, "ceo"))))[0] ?? null;
}

/** The wake note: names the note id and where it came from, never the note's text (it may be from outside). */
export function feedbackNoteWakeText(note: { id: string; source: string }, opts: { forCeo: boolean }): string {
  const lead = `New feedback note ${note.id} is in the feedback inbox (via ${note.source}). Read it with the feedback tool (action note, noteId ${note.id});`;
  if (opts.forCeo) return `${lead} read the inbox too, link each request to a feature (create one if none fits) with how much it matters to them, and mark each note processed. Don't build anything yet; just triage. The company has no Support agent, so this came to you.`;
  return `${lead} read the inbox too, link each request to a feature (create one if none fits) with how much it matters to them, mark each note processed, or archive it when it is not feedback (a misfiled agent status note, a test, a duplicate).`;
}
