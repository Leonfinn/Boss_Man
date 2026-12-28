// BOS-4167: ticket references named on a card, resolved to this company's tickets. Shared by the Decisions screen's
// card list and the ticket page's open-card box, so a standalone BOS-3455 links its ticket there while a number inside
// a wiki page name or address ("engineering/bos-3455-…", "#/wiki/<company>/bos-3455-…") stays part of that path.
import { and, eq, inArray } from "drizzle-orm";
import { ticketRef } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { companies, tickets } from "../db/schema.js";

/**
 * Ticket references (BOS-70) written in a card's text. A reference that matches nothing in the card's company is left
 * out, so it stays plain text. BOS-4167: the same whole-word rule as the web linker (links.ts): a slash or dash before
 * a reference, or one inside a path with a word or digit before it, is not a ticket; a slash-separated list
 * ("BOS-12/BOS-13") is read as both, and the number is capped at 9 digits like the old pattern so a long number
 * elsewhere in a card can never reach the int4 ticket-number query.
 */
export const CARD_REF_PATTERN = /(?<![\w/\-])(?<!\[\[)(?:[A-Za-z][A-Za-z0-9]*-\d{1,9})(?:\/(?:[A-Za-z][A-Za-z0-9]*-\d{1,9}))*(?![\w-]|\/[A-Za-z])/g;

export const refsIn = (text: string) => [...text.matchAll(CARD_REF_PATTERN)].flatMap((m) => m[0].split("/").map((r) => r.toUpperCase()));

export type ResolvedRef = { ticketId: string; title: string; ref: string };

/** The tickets each card's text names, by card id and upper-case reference. */
export async function resolveRefs(db: Db, cards: Array<{ id: string; companyId: string; text: string }>) {
  const wanted = cards.map((c) => ({ ...c, found: [...new Set(refsIn(c.text))] }));
  const numbers = [...new Set(wanted.flatMap((w) => w.found.map((r) => Number(r.slice(r.lastIndexOf("-") + 1)))))];
  // lost on restart, harmless because it only lives for this one call
  const byCompany = new Map<string, Map<string, ResolvedRef>>();
  if (numbers.length) {
    const rows = await db
      .select({ id: tickets.id, title: tickets.title, number: tickets.number, companyId: tickets.companyId, prefix: companies.ticketPrefix })
      .from(tickets)
      .innerJoin(companies, eq(companies.id, tickets.companyId))
      .where(and(inArray(tickets.number, numbers), inArray(tickets.companyId, [...new Set(cards.map((c) => c.companyId))])));
    for (const r of rows) {
      const ref = ticketRef(r.prefix, r.number);
      if (!ref) continue;
      const m = byCompany.get(r.companyId) ?? new Map();
      m.set(ref.toUpperCase(), { ticketId: r.id, title: r.title, ref });
      byCompany.set(r.companyId, m);
    }
  }
  return new Map(
    wanted.map((w) => [
      w.id,
      Object.fromEntries(w.found.flatMap((r) => { const t = byCompany.get(w.companyId)?.get(r); return t ? [[r, t]] : []; })) as Record<string, ResolvedRef>,
    ]),
  );
}
