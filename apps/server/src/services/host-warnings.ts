// A warning on Settings → This host that lasts (BOS-2674). The host reports every minute or so. A failing check or an
// add-on that is not running, seen in two different reports in a row, is no longer a blip: the CEO gets one alert, so the
// owner is never the first to notice. The alert closes by itself once the host stops reporting the problem.
// Nothing here names a container, a path or a host: the keys are whatever the host reported.
import { eq } from "drizzle-orm";
import { isFailingCheck } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { settings } from "../db/schema.js";
import { releaseClearedKey } from "./card-keys.js";
import { HOST_FACTS_KEY, HOST_REPORT_FRESH_MS, type HostFactsRecord } from "./host-facts.js";
import { ownerFollowUp } from "./owner-follow-up.js";
import { isStraightToOwner } from "./work-kind-settings.js";

const STREAK_KEY = "host_warning_streaks";
/** Reports in a row that show the same warning before the CEO is told. */
export const WARNING_REPORTS = 2;
export const hostWarningAlertKey = (key: string) => `alert:host-warning:${key}`;
export const hostWarningOwnerKey = (key: string) => `alert:host-warning-owner:${key}`;
/** How long the CEO's card may stay unanswered before the owner gets a notice (BOS-2721). */
export const HOST_WARNING_OWNER_AFTER_MS = 30 * 60_000;

/**
 * `cardId` (BOS-3369): the CEO's card raised for this run of reports. A streak gets one card, so no later report raises
 * another. The entry goes when the warning does, and the answered card's key is let go then (BOS-4788), so a warning that
 * comes back starts a new streak, a new card, and a panel line without the old answer.
 */
type Streaks = Record<string, { reports: number; since: string; cardId?: string }>;
type Streak = { lastReportedAt: string | null; warnings: Streaks };

/** Add-on states that are not a warning: running, or taken down on purpose (set up before, containers gone, BOS-4485). */
export const ADDON_NOT_A_WARNING = new Set(["running", "taken_down"]);

/** The reported facts that are a warning now: a failing check, or an add-on that is neither running nor taken down. */
export function warningKeys(facts: Record<string, { value: string }>): string[] {
  const out: string[] = [];
  for (const [k, f] of Object.entries(facts)) {
    const v = f.value.trim();
    if (!v) continue;
    if (k.startsWith("addon.") ? !ADDON_NOT_A_WARNING.has(v.toLowerCase()) : isFailingCheck(k, v)) out.push(k);
  }
  return out.sort();
}

async function readStreak(db: Db): Promise<Streak> {
  const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, STREAK_KEY));
  const v = row?.value as Partial<Streak> | undefined;
  return { lastReportedAt: typeof v?.lastReportedAt === "string" ? v.lastReportedAt : null, warnings: v?.warnings && typeof v.warnings === "object" ? v.warnings : {} };
}

/** For the closer: null while the host still reports this warning, otherwise why the alert can go. */
export async function hostWarningGoneReason(db: Db, key: string): Promise<string | null> {
  const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, HOST_FACTS_KEY));
  const rec = row?.value as Partial<HostFactsRecord> | undefined;
  if (!rec?.facts) return null;
  return warningKeys(rec.facts).includes(key) ? null : `the host no longer reports "${key}" as a problem`;
}

export type HostWarningDeps = {
  now: () => Date;
  /** The newest folded host facts (hostFacts.sync). */
  facts: () => Promise<HostFactsRecord>;
  homeCompany: () => Promise<string | null>;
  isOpen: (dedupeKey: string) => Promise<boolean>;
  /** The newest card with this dedupe key, open or answered (BOS-2721): when it was raised and what the CEO answered. */
  card?: (dedupeKey: string) => Promise<Card | null>;
  /** BOS-3369: the card by id, answered or not (`card` no longer finds a card whose key was let go). */
  cardById?: (id: string) => Promise<Card | null>;
  /**
   * The open ticket that names this warning key, if any, with its assignee and the first work run they started on it (BOS-2737).
   * With `companyId` only that company's tickets count: the owner notice is gated on it, so another company's ticket must not
   * suppress or withdraw it. Without one, the panel's display-only view across the install.
   */
  ticketFor?: (key: string, companyId?: string) => Promise<WarningTicket | null>;
  raise: (input: Record<string, unknown>) => Promise<unknown>;
  /** BOS-3369, the receipt: whether a CEO run with the host-warning wake reason started at or after `since`. */
  ceoRanSince?: (companyId: string, since: Date) => Promise<boolean>;
  /** BOS-3369: wakes the CEO again about an open card (the scheduler's notify, with HOST_WARNING_REASON). */
  wakeCeo?: (companyId: string, note: string) => Promise<unknown>;
  log?: (m: string) => void;
};

type Card = { id?: string; status: string; tier?: string; createdAt: Date; answer: string | null };

/** BOS-3369: how long after the CEO's card is raised, with no host-warning run started, the CEO is woken again. */
export const HOST_WARNING_REWAKE_MS = 5 * 60_000;

/** `ticket` is the open ticket that names this warning's key in its title or body (the card asks the CEO to put it there). */
export type WarningHandling = {
  /** watching: no card yet. ceo_told / ceo_answered: CEO card. owner_told / owner_answered: sent straight to the owner. */
  state: "watching" | "ceo_told" | "ceo_answered" | "owner_told" | "owner_answered";
  reports: number;
  since: string;
  /** When the card was raised (ISO), with the states that have a card. */
  alertedAt?: string;
  /** The answer note on the card, with ceo_answered / owner_answered. */
  answer?: string;
  ticket?: WarningTicket;
};

/** The ticket open for a warning: `agent` is its assignee's name (null when unassigned), `startedAt` their first work run on it (ISO). */
export type WarningTicket = { ref: string; title: string; agent?: string | null; startedAt?: string };

export function hostWarningService(db: Db, deps: HostWarningDeps) {
  return {
    /** One pass: count each warning once per host report; raise the CEO's alert when it has lasted. Returns the keys raised. */
    async check(): Promise<string[]> {
      const rec = await deps.facts();
      // BOS-4655: an image install has no host deployer (hostName is null); container-only readings are not host reports.
      if (!rec.reportedAt || !rec.hostName) return [];
      const age = deps.now().getTime() - Date.parse(rec.reportedAt);
      if (!Number.isFinite(age) || age > HOST_REPORT_FRESH_MS) return []; // a silent host is the stale-record warning's business, not a repeat of the old report
      const prev = await readStreak(db);
      const keys = warningKeys(rec.facts);
      const fresh = prev.lastReportedAt !== rec.reportedAt;
      const next: Streaks = {};
      for (const k of keys) {
        const old = prev.warnings[k];
        next[k] = old ? { ...old, reports: old.reports + (fresh ? 1 : 0) } : { reports: 1, since: rec.reportedAt };
      }
      const save = async () => {
        const value: Streak = { lastReportedAt: rec.reportedAt, warnings: next };
        await db.insert(settings).values({ key: STREAK_KEY, value }).onConflictDoUpdate({ target: settings.key, set: { value } });
      };
      for (const k of Object.keys(prev.warnings)) {
        if (next[k]) continue;
        await releaseClearedKey(db, hostWarningAlertKey(k));
        await releaseClearedKey(db, hostWarningOwnerKey(k));
      }
      if (fresh || JSON.stringify(next) !== JSON.stringify(prev.warnings)) await save();
      const raised: string[] = [];
      const lasting = keys.filter((k) => next[k]!.reports >= WARNING_REPORTS);
      if (!lasting.length) return raised;
      const companyId = await deps.homeCompany();
      if (!companyId) return raised;
      let tagged = false;
      for (const k of lasting) {
        if (await deps.isOpen(hostWarningAlertKey(k))) {
          // A streak saved before BOS-3369 has no card id: adopt the open card, so answering it doesn't raise another.
          const id = next[k]!.cardId ? undefined : (await deps.card?.(hostWarningAlertKey(k)))?.id;
          if (id) (next[k]!.cardId = id), (tagged = true);
          await this.rewake(companyId, k);
          await this.escalate(companyId, k, rec.facts[k]!.value.trim(), raised, next[k]!.cardId);
          continue;
        }
        if (next[k]!.cardId) {
          // The CEO answered this streak's card: it stays the one until the warning goes. A notice already out closes by its
          // ceoCardAnswered condition; one whose ticket now exists is withdrawn here (BOS-3397).
          await this.escalate(companyId, k, rec.facts[k]!.value.trim(), raised, next[k]!.cardId);
          continue;
        }
        const value = rec.facts[k]!.value.trim();
        const straight = await isStraightToOwner(db, companyId, "update_alerts");
        const question = straight
          ? `Settings → This host has shown "${k}" = "${value}" in ${next[k]!.reports} host reports in a row (since ${next[k]!.since}). Check Settings → This host for details. This card closes by itself when the host stops reporting it. No agent checked this first because “Update and host alerts” is set to “Straight to me”.`
          : `Settings → This host has shown "${k}" = "${value}" in ${next[k]!.reports} host reports in a row (since ${next[k]!.since}). The owner has not been asked to do anything. Find out what is behind it (host facts, the runner and server status, the open tickets), say on Settings → This host whether it matters, and open a ticket if it needs work (put the exact key "${k}" in the ticket's title or body: the panel links the ticket by it). This card closes by itself when the host stops reporting it.`;
        const card = await deps.raise({
          companyId,
          kind: "host_warning",
          question,
          from: "ceo",
          why: "a host warning has lasted across reports and nobody is handling it yet",
          dedupeKey: hostWarningAlertKey(k),
          clearWhen: [{ kind: "hostWarningGone", key: k }],
          context: { hostWarning: { key: k, value, since: next[k]!.since } },
        });
        if (card) {
          const id = (card as { id?: unknown }).id;
          if (typeof id === "string") (next[k]!.cardId = id), (tagged = true);
          raised.push(k);
          deps.log?.(`host warning: told the ${straight ? "owner" : "CEO"} about ${k}`);
        }
      }
      if (tagged) await save();
      return raised;
    },

    /**
     * BOS-3369, the receipt: the card is open, 5 minutes have passed and no CEO run with the host-warning reason has started
     * since it was raised (its wake was held, dropped or lost), so the CEO is woken again. Checked on every pass until a run
     * starts or the card closes; a repeat joins the wake still waiting (scheduler notify), so it never starts a second run.
     */
    async rewake(companyId: string, k: string): Promise<void> {
      if (!deps.ceoRanSince || !deps.wakeCeo) return;
      const card = await deps.card?.(hostWarningAlertKey(k));
      // BOS-5039: when "Update and host alerts" is "Straight to me", the card is already with the owner, so never re-wake the CEO.
      if (!card || card.status !== "open" || card.tier === "owner") return;
      if (deps.now().getTime() - card.createdAt.getTime() < HOST_WARNING_REWAKE_MS) return;
      if (await deps.ceoRanSince(companyId, card.createdAt)) return;
      await deps.wakeCeo(
        companyId,
        `A host-warning alert is waiting on you${card.id ? ` (decision ${card.id})` : ""}: Settings → This host still shows "${k}", the alert was raised ${Math.round((deps.now().getTime() - card.createdAt.getTime()) / 60_000)} minutes ago, and no run of yours has started on it yet. Read it with the decisions tool, then answer it with a note (whether it matters) or open a ticket with the exact key "${k}" in it.`,
      );
      deps.log?.(`host warning: no CEO run on ${k} yet, woke the CEO again`);
    },

    /**
     * BOS-2721: the CEO's card has sat open and unanswered for 30 minutes. The ceiling of the card is the CEO, so it
     * never climbs by itself; one info notice goes to the owner's queue instead, and closes with the warning.
     */
    async escalate(companyId: string, k: string, value: string, raised: string[], cardId?: string): Promise<void> {
      // BOS-3397: the streak's own card by id, so an answered card is seen as answered; else the open card by key.
      const card = (cardId && deps.cardById ? await deps.cardById(cardId).catch(() => null) : null) ?? (await deps.card?.(hostWarningAlertKey(k)));
      const id = card?.id ?? cardId;
      // BOS-5039: when the host-warning card itself is already on the owner's queue, do not raise a second owner follow-up card.
      if (!card || !id || card.tier === "owner") return;
      const result = await ownerFollowUp(db, { now: deps.now, raise: deps.raise })({
        companyId,
        ceoCard: { id, status: card.status, createdAt: card.createdAt, answer: card.answer },
        afterMs: HOST_WARNING_OWNER_AFTER_MS,
        ownerKey: hostWarningOwnerKey(k),
        // An open ticket that names the key means the CEO has already dealt with it, even when the card is not answered.
        // Only this company's tickets: the notice is gated on it (a ticket in another company that quotes the key must not hide it).
        ticket: (await deps.ticketFor?.(k, companyId).catch(() => null)) ?? null,
        ceoRan: card.status === "open" ? await deps.ceoRanSince?.(companyId, card.createdAt).catch(() => undefined) : undefined,
        question: (handling) =>
          `Settings → This host still shows "${k}" = "${value}", and the CEO's alert (raised ${card.createdAt.toISOString().slice(11, 16)} UTC) has been open for over 30 minutes. ${handling} Nothing for you to do unless you want to look: this closes by itself when the CEO answers the alert, a ticket for it is opened, or the host stops reporting it.`,
        alert: { kind: "host_warning_owner", why: "the CEO has not answered a host warning in 30 minutes, so the owner should know", clearWhen: [{ kind: "hostWarningGone", key: k }], context: { hostWarning: { key: k, value } } },
      });
      if (result === "raised") {
        raised.push(`${k} (owner)`);
        deps.log?.(`host warning: ${k} unanswered for 30 minutes, told the owner`);
      }
    },

    /** What the panel says Boss Man is doing about each current warning, by key. */
    async handling(): Promise<Record<string, WarningHandling>> {
      const s = await readStreak(db);
      const out: Record<string, WarningHandling> = {};
      for (const [k, w] of Object.entries(s.warnings)) {
        const ticket = (await deps.ticketFor?.(k).catch(() => null)) ?? undefined;
        // BOS-3369: this streak's own card by id (by key, a later card could be found); without one, the open card by key.
        const own = w.cardId && deps.cardById ? await deps.cardById(w.cardId).catch(() => null) : null;
        const card = own ?? (await deps.card?.(hostWarningAlertKey(k)).catch(() => null)) ?? ((await deps.isOpen(hostWarningAlertKey(k))) ? { status: "open", createdAt: null, answer: null } : null);
        const alertedAt = card?.createdAt ? { alertedAt: card.createdAt.toISOString() } : {};
        const ownerCard = (card as Card | null)?.tier === "owner";
        if (!card) out[k] = { state: "watching", reports: w.reports, since: w.since };
        else if (card.status === "open") out[k] = { state: ownerCard ? "owner_told" : "ceo_told", reports: w.reports, since: w.since, ...alertedAt };
        else out[k] = { state: ownerCard ? "owner_answered" : "ceo_answered", reports: w.reports, since: w.since, ...alertedAt, ...(card.answer ? { answer: card.answer } : {}) };
        if (ticket) out[k]!.ticket = ticket;
      }
      return out;
    },
  };
}
export type HostWarnings = ReturnType<typeof hostWarningService>;
