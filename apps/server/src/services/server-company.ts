// BOS-3461: which company looks after this server. Boss Man itself belongs to no company, but a card needs one, so
// every server-level card and alert (update cards, a failed update's diagnosis ticket, the daily backup, token end
// dates, host warnings, the platform copy of "no progress") goes to one company's CEO. Until BOS-3461 that was always
// the oldest company, copied in about 14 places; now the owner chooses it in Settings → Server and runner → This
// server, and every recipient asks serverCompany().
//
// Two lookups, kept apart on purpose:
// - serverCompany(): who receives server cards. The owner's choice, else the oldest active company.
// - oldestCompany(): whose merges are Boss Man's own code going live (self-deploy's runner-need and merge-order
//   reads, go-live-wait, missed-merges, review-hold-actions, ci-preflight). That is about Boss Man's own repo, which
//   lives in the oldest company, not about who gets alerts, so the owner's choice must not move it.
import { and, asc, eq, isNull } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { agents, companies, settings } from "../db/schema.js";
import type { NotifyInput } from "./notifications.js";

export const SERVER_COMPANY_KEY = "server_company";
/** The fallback the owner was last told about, so the notice goes out once per cause, not on every card. */
export const SERVER_COMPANY_FALLBACK_KEY = "server_company_fallback";

type Saved = { companyId?: string };
export type ServerCompanyFallback = { chosenId: string; chosenName: string | null; why: "removed" | "paused"; usedId: string; usedName: string };

/** The oldest company: Boss Man's own repo. Only for "which merges are Boss Man's own", never for who gets a card. */
export async function oldestCompany(db: Db): Promise<string | null> {
  const [c] = await db.select({ id: companies.id }).from(companies).orderBy(asc(companies.createdAt)).limit(1);
  return c?.id ?? null;
}

async function saved(db: Db): Promise<string | null> {
  const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, SERVER_COMPANY_KEY));
  return (row?.value as Saved | undefined)?.companyId ?? null;
}

/** The company serverCompany() uses, and the fallback in force (the saved company is gone or paused), if any. */
export async function resolveServerCompany(db: Db): Promise<{ id: string | null; chosen: string | null; fallback: ServerCompanyFallback | null }> {
  const all = await db.select({ id: companies.id, name: companies.name, paused: companies.paused }).from(companies).orderBy(asc(companies.createdAt));
  const chosen = await saved(db);
  const pick = chosen ? all.find((c) => c.id === chosen) : undefined;
  if (pick && !pick.paused) return { id: pick.id, chosen, fallback: null };
  // A paused company starts no runs, so its CEO could never act on the card: the oldest active one gets it instead,
  // and only when every company is paused the oldest of all, so a card is never sent to nobody while one exists.
  const used = all.find((c) => !c.paused) ?? all[0];
  if (!used) return { id: null, chosen, fallback: null };
  const fallback = chosen ? { chosenId: chosen, chosenName: pick?.name ?? null, why: pick ? ("paused" as const) : ("removed" as const), usedId: used.id, usedName: used.name } : null;
  return { id: used.id, chosen, fallback };
}

/**
 * The company whose CEO gets every server-level card and alert (BOS-3461). With `notify`, a fallback from the owner's
 * choice tells the owner once per cause (the stored fallback key), and the stored key is cleared once it ends.
 */
export async function serverCompany(db: Db, opts: { notify?: (n: NotifyInput) => Promise<unknown> } = {}): Promise<string | null> {
  const r = await resolveServerCompany(db);
  if (opts.notify) await tellFallback(db, r.fallback, opts.notify).catch(() => undefined);
  return r.id;
}

async function tellFallback(db: Db, fb: ServerCompanyFallback | null, notify: (n: NotifyInput) => Promise<unknown>) {
  const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, SERVER_COMPANY_FALLBACK_KEY));
  const told = row?.value as { chosenId?: string; why?: string; usedId?: string } | undefined;
  if (!fb) {
    if (row) await db.delete(settings).where(eq(settings.key, SERVER_COMPANY_FALLBACK_KEY));
    return;
  }
  if (told && told.chosenId === fb.chosenId && told.why === fb.why && told.usedId === fb.usedId) return;
  const value = { chosenId: fb.chosenId, why: fb.why, usedId: fb.usedId };
  await db.insert(settings).values({ key: SERVER_COMPANY_FALLBACK_KEY, value }).onConflictDoUpdate({ target: settings.key, set: { value } });
  await notify({ companyId: null, level: "flag", title: `Server cards now go to ${fb.usedName}`, body: fallbackWords(fb), link: "#/settings/server" });
}

/** The one sentence for a fallback, shared by the owner's notice and the Settings line. */
export function fallbackWords(fb: ServerCompanyFallback): string {
  const who = fb.chosenName ?? "The company you chose to look after this server";
  const what = fb.why === "removed" ? "no longer exists" : "is paused";
  return `${who} ${what}, so server cards and alerts go to ${fb.usedName}'s CEO. Choose again in Settings → Server and runner → This server.`;
}

/** The live CEO of the company that looks after this server, with that company's id. */
export async function serverCeo(db: Db, opts: { notify?: (n: NotifyInput) => Promise<unknown> } = {}): Promise<{ id: string; name: string; companyId: string } | null> {
  const companyId = await serverCompany(db, opts);
  if (!companyId) return null;
  const [ceo] = await db.select({ id: agents.id, name: agents.name }).from(agents).where(and(eq(agents.companyId, companyId), eq(agents.role, "ceo"), isNull(agents.retiredAt)));
  return ceo ? { ...ceo, companyId } : null;
}

/** Saves the owner's choice; null goes back to the default (the oldest company). False for a company that doesn't exist. */
export async function setServerCompany(db: Db, companyId: string | null): Promise<boolean> {
  if (companyId === null) {
    await db.delete(settings).where(eq(settings.key, SERVER_COMPANY_KEY));
    return true;
  }
  const [c] = await db.select({ id: companies.id }).from(companies).where(eq(companies.id, companyId));
  if (!c) return false;
  const value = { companyId };
  await db.insert(settings).values({ key: SERVER_COMPANY_KEY, value }).onConflictDoUpdate({ target: settings.key, set: { value } });
  return true;
}

/** What Settings → This server shows: every company, the saved choice, the oldest (the default), the one in use and any fallback. */
export async function serverCompanyView(db: Db) {
  const all = await db.select({ id: companies.id, name: companies.name, paused: companies.paused }).from(companies).orderBy(asc(companies.createdAt));
  const r = await resolveServerCompany(db);
  return { companies: all, chosen: r.chosen, oldestId: all[0]?.id ?? null, inUse: r.id, fallback: r.fallback ? { ...r.fallback, words: fallbackWords(r.fallback) } : null };
}
