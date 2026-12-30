// BOS-2288: a ticket in "Merged, watching" may name the event that wakes it (set_ticket_state watching_for +
// watch_trigger). When the event happens, the watchers of that trigger are woken once each, on their own ticket.
// BOS-2082 sat watching while 20 GitHub runs failed and nothing woke its owner; this closes that gap.
import { and, eq, gte, inArray, isNotNull, isNull, lte, ne, or } from "drizzle-orm";
import { WATCH_TRIGGERS, type WatchTrigger } from "@boss-man/shared";
import { tickets, updateHolds } from "../db/schema.js";
import type { Db } from "../db/client.js";
import { DAILY_WATCH_NOTE } from "./check-wording.js";
import { stagesLine, updateStages } from "./update-stages.js";
import { markFired, pruneEndedSubscriptions, subscribersOf } from "./event-subscriptions.js";

export type WatchNotify = (agentId: string, input: { ticketId: string; reason: string; note: string; priority?: number }) => Promise<unknown>;

export const WATCH_TRIGGER_REASON = "watch trigger";

const WHAT: Record<WatchTrigger, string> = {
  gate_ci_failed: "a GitHub CI wait at the merge gate ended in a failure",
  github_main_failed: "a GitHub CI run failed on the main branch",
  host_script_live: "the host's deployer script went live (the script it runs now matches the repo's copy)",
  server_update: "a server update ended",
  runner_update: "a runner update ended",
};

/**
 * Wakes the assignee of every blocked, merged ticket that is watching for `trigger`. `detail` says which ticket or job
 * it was. Returns how many watchers were woken. A failed wake never stops the event that caused it.
 *
 * BOS-3707: only a watch that names the trigger (watch_trigger) is woken. Until then a watch with no trigger whose words
 * said "real update", "next update" or "wrap-up" was woken by every server update and every runner update, whatever
 * event it really waited for (BOS-1225 waits on a real update of the image-install updater on x86 and arm64, which
 * neither update brings, and was woken 25 to 34 times a week to post the same reply). Words never wake a watch now.
 */
export async function wakeWatchers(db: Db, notify: WatchNotify | undefined, trigger: WatchTrigger, detail: string, opts?: { exceptTicketId?: string; liveSince?: Date }): Promise<number> {
  if (!notify || !WATCH_TRIGGERS.includes(trigger)) return 0;
  // BOS-3111: the subscription table is the record of who waits on which event; the trigger column stays as a second
  // way in (one wake per ticket either way).
  await pruneEndedSubscriptions(db).catch(() => undefined);
  const subs = await subscribersOf(db, trigger);
  const rows = await db
    .select({ id: tickets.id, agentId: tickets.assigneeAgentId, title: tickets.title, watchingFor: tickets.watchingFor, watchTrigger: tickets.watchTrigger, goLiveWait: tickets.goLiveWait, liveAt: tickets.liveAt })
    .from(tickets)
    .where(
      and(
        or(eq(tickets.watchTrigger, trigger), subs.length ? inArray(tickets.id, subs) : undefined),
        isNotNull(tickets.assigneeAgentId),
        // BOS-2417: a check ticket that took the watch of its parent (closed at go-live) has no merge of its own.
        // DR-080 step B: Watching is where these wait, read from the stored state alone.
        or(eq(tickets.systemState, "watching"), and(ne(tickets.systemState, "done"), isNotNull(tickets.checksTicketId))),
      ),
    );
  let woken = 0;
  for (const r of rows) {
    if (!r.agentId || r.id === opts?.exceptTicketId) continue;
    if (!subs.includes(r.id) && r.watchTrigger !== trigger) continue;
    // BOS-4355: the update that makes this ticket live also releases its go-live wait (releaseGoLiveWaiters), which
    // wakes it with "after merge". Don't send a second "watch trigger" wake for the same update. This holds while the
    // ticket still waits (goLiveWait set) and if the go-live release already ran during this update (liveAt since then).
    const waitMatches = (trigger === "server_update" && (r.goLiveWait === "server" || r.goLiveWait === "both")) || (trigger === "runner_update" && (r.goLiveWait === "runner" || r.goLiveWait === "both"));
    const wentLiveThisUpdate = !!opts?.liveSince && !!r.liveAt && r.liveAt.getTime() >= opts.liveSince.getTime();
    if (waitMatches || ((trigger === "server_update" || trigger === "runner_update") && wentLiveThisUpdate)) {
      if (subs.includes(r.id)) await markFired(db, r.id, trigger, detail);
      continue;
    }
    const w = (await notify(r.agentId, { ticketId: r.id, reason: WATCH_TRIGGER_REASON, priority: 2, note: `Your watch fired: ${WHAT[trigger]} (${detail}). You were watching for: ${r.watchingFor ?? r.title}. Look at it now and report on this ticket, or keep watching.` }).catch(() => null)) as { status?: string } | null;
    if (w && w.status !== "dropped") woken++;
    if (subs.includes(r.id)) await markFired(db, r.id, trigger, detail);
  }
  return woken;
}

/**
 * BOS-3707: a watch names the event that wakes it (watch_trigger) or, for what Boss Man can't see, an outside reason
 * (watch_outside); only the second gets a daily re-read. Watches set before that name neither (21 of 31 on 5 Dec). Each
 * one's assignee is asked once, here, to name a trigger, give a reason or end the watch; the old daily re-read of a
 * watch that names neither is cleared, so nothing keeps re-reading it for no reason. The ask is marked on the ticket
 * (watchAskedAt), so a restart or a second pass asks no one twice. Returns how many were asked.
 */
export async function askUnnamedWatches(db: Db, notify: WatchNotify | undefined, now: () => Date = () => new Date()): Promise<number> {
  if (!notify) return 0;
  const rows = await db
    .select({ id: tickets.id, agentId: tickets.assigneeAgentId, watchingFor: tickets.watchingFor, monitorNote: tickets.monitorNote })
    .from(tickets)
    // Only a watch an agent set (watching_for): a ticket Boss Man moved to Watching with no watch of its own has no daily
    // re-read and waits for its go-live and its checks, which wake it by themselves.
    .where(and(eq(tickets.systemState, "watching"), isNotNull(tickets.watchingFor), isNotNull(tickets.assigneeAgentId), isNull(tickets.watchTrigger), isNull(tickets.watchOutside), isNull(tickets.watchAskedAt)));
  let asked = 0;
  for (const r of rows) {
    if (!r.agentId) continue;
    const w = (await notify(r.agentId, {
      ticketId: r.id,
      reason: WATCH_TRIGGER_REASON,
      note: `Your watch names no event Boss Man can match and no outside reason${r.watchingFor ? ` (you were watching for: ${r.watchingFor})` : ""}. Boss Man no longer re-reads it every day. Do one of three things on this ticket: call set_ticket_state with state watching, watching_for and watch_trigger (${WATCH_TRIGGERS.join(", ")}) when an event Boss Man records is what you wait for; call it with watching_for and watch_outside (one line on what Boss Man can't see, for example a panel only the owner can open) when only a daily read can settle it; or finish the watch (report the criteria you can, and close or hand on the rest). Leave watch_until out to keep the end date the watch has now.`,
    }).catch(() => null)) as { status?: string } | null;
    if (!w || w.status === "dropped") continue;
    const dailyRead = r.monitorNote?.startsWith(DAILY_WATCH_NOTE);
    await db.update(tickets).set({ watchAskedAt: now(), ...(dailyRead ? { monitorAt: null, monitorOutside: null, monitorAttempts: 0 } : {}) }).where(eq(tickets.id, r.id));
    asked++;
  }
  return asked;
}

const hhmm = (d: Date) => `${d.toISOString().slice(11, 16)} UTC`;

/**
 * BOS-2755: whether the owner pressed Ask agents to wrap up for an update that ran from `from` to `to`, read from the
 * update-hold record (BOS-2408), which outlives the hold itself: a wrap-up tied to a server update can lift on the
 * pass before the server's own "ended" is read. A wrap-up hold, or a runner hold that took one over ("Wrap-up asked"),
 * that was on at any time in the window counts. Returns when it was asked, or null.
 */
export async function wrapUpDuring(db: Db, from: Date, to: Date): Promise<Date | null> {
  return (await wrapUpRecord(db, from, to)).asked;
}

/** BOS-2811: the lines the hold record keeps about a wrap-up (what it was tied to, the banner's words, how it lifted). */
export const WRAP_LINE = /^Wrap-up (tied to:|banner said:|lifted \()/;

/** When the wrap-up was asked, and the recorded lines of every wrap-up that was on in the window, oldest first. */
export async function wrapUpRecord(db: Db, from: Date, to: Date): Promise<{ asked: Date | null; lines: string[] }> {
  const rows = await db
    .select({ startedAt: updateHolds.startedAt, kind: updateHolds.kind, events: updateHolds.events })
    .from(updateHolds)
    .where(and(lte(updateHolds.startedAt, to), or(isNull(updateHolds.endedAt), gte(updateHolds.endedAt, from))))
    .orderBy(updateHolds.startedAt);
  let first: Date | null = null;
  const lines: string[] = [];
  for (const r of rows) {
    const asked = r.kind === "wrapup" ? r.startedAt : (() => { const e = r.events.find((x) => x.text === "Wrap-up asked"); return e ? new Date(e.at) : null; })();
    if (asked && (!first || asked < first)) first = asked;
    if (asked) for (const e of r.events) if (WRAP_LINE.test(e.text)) lines.push(`${hhmm(new Date(e.at))}: ${e.text}`);
  }
  return { asked: first, lines };
}

/** The wake's detail for an update that ended: which one (commit, times), how it ended, and whether a wrap-up was pressed. */
export function updateDetail(u: { what: "server" | "runner"; commit: string; result: string; started: Date | null; ended: Date; wrapUpAt: Date | null; wrapLines?: string[] }): string {
  const ran = u.started ? `from ${hhmm(u.started)} to ${hhmm(u.ended)}` : `at ${hhmm(u.ended)}`;
  const wrap = u.wrapUpAt ? `a wrap-up was pressed for it (asked ${hhmm(u.wrapUpAt)})` : "no wrap-up was pressed for it";
  // BOS-2811: what the hold record kept of the wrap-up (its tie, the banner's exact words, how it lifted), to quote.
  const lines = u.wrapUpAt && u.wrapLines?.length ? ` Recorded wrap-up lines: ${u.wrapLines.map((l) => `[${l}]`).join(" ")}` : "";
  return `${u.what} update to ${u.commit.slice(0, 8) || "an unknown commit"} ended "${u.result}" ${ran} on ${u.ended.toISOString().slice(0, 10)}; ${wrap}${lines}`;
}

/** Wakes the watchers of a server or runner update that ended. Never throws. */
export async function wakeUpdateWatchers(db: Db, notify: WatchNotify | undefined, u: { what: "server" | "runner"; commit: string; result: string; started: Date | null; ended: Date; wrapUpAt?: Date | null }, log?: (m: string) => void): Promise<number> {
  try {
    if (!notify) return 0;
    // The window starts a little before the update so a wrap-up pressed just before it was sent still counts.
    const from = new Date((u.started ?? u.ended).getTime() - 10 * 60_000);
    const rec = await wrapUpRecord(db, from, u.ended);
    const wrapUpAt = u.wrapUpAt ?? rec.asked;
    // BOS-4576: how long each stage took, from the runner update's own record (a build that broke has none).
    const [row] = u.what === "runner" && u.started ? await db.select().from(updateHolds).where(eq(updateHolds.startedAt, u.started)) : [];
    const stages = row ? updateStages(row) : null;
    const detail = updateDetail({ ...u, wrapUpAt, wrapLines: rec.lines }) + (stages ? `; stages: ${stagesLine(stages)}` : "");
    return await wakeWatchers(db, notify, u.what === "server" ? "server_update" : "runner_update", detail, { liveSince: u.started ?? u.ended });
  } catch (err) {
    log?.(`waking the ${u.what}-update watchers failed: ${(err as Error).message}`);
    return 0;
  }
}
