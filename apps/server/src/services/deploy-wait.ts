// Server updates wait for a quiet machine (BOS-420, DR-008 Q3). On 3 Nov an approved update started on a host
// that was already full: it built an image and ran a second server beside the live one, the host ran out of
// memory and the update was switched back. Now an approved update is not sent to the host deployer at once.
// It waits until the machine is quiet: enough free memory (the host's own headroom report), no merge check in
// flight, and only a few runs going. While it waits, and through the update's standby window, a soft hold
// makes room: no new merge check starts and the scheduler starts fewer runs. Runs and checks already going
// finish normally; nothing is cut off. After the window it hands over to the runner update's drain (DR-006).
//
// The whole wait is one `settings` row, so a restart or a blue/green swap keeps it (no migration). Its deadline
// is an absolute time and its card is keyed on that deadline, so a restart neither resets the wait nor asks twice.
// After 30 minutes the owner gets one card (keep waiting, update now anyway, cancel). Answered or not, the wait ends 60
// minutes after the approval: the update goes ahead if only checks or runs are in the way, and is not sent if memory is
// short. A soft hold older than 3 hours lifts itself with a page so work can't stay capped for ever.
import { and, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { decisions, settings } from "../db/schema.js";
import { AnswerError, CANCEL_UPDATE, DEPLOY, DEPLOY_AND_RUNNERS, KEEP_WAITING_UNTIL, QUIET_FIRST, UPDATE_NOW_ANYWAY, markDecisionNotificationRead } from "./decisions.js";
import type { NotifyInput } from "./notifications.js";
import { notifyCeoPlansCardClosed } from "./plan-refs.js";
import { DIAGNOSIS_RESULT_WORDS, type Available, type DeployStatus, type Headroom } from "./self-deploy.js";
import { DEPLOY_WAIT_KEY, quietRuns as envQuietRuns, softHold } from "./deploy-wait-hold.js";
import { WAIT_RULES, memoryInTheWay, quietWaitEnd, serverWaitOf } from "./update-waits.js";
import { SERVER_HOLD_KIND, updateHoldHistory } from "./update-hold-history.js";
import { stampCardEnd } from "./card-end.js";
import { serverCompany } from "./server-company.js";
import { isStraightToOwner, raiseStraightCard } from "./work-kind-settings.js";

export { DEPLOY_WAIT_KEY, SOFT_HOLD_MAX_MS } from "./deploy-wait-hold.js";
export const WAIT_MINUTES = 30;
/** A host report older than this means the deployer has stopped ticking (or the host is too loaded to tick). */
export const HEADROOM_STALE_MS = 3 * 60_000;
/** How long the hold waits after the window for the runner update to start its own drain. */
export const HANDOVER_MS = 30 * 60_000;
/**
 * A request recorded as sent that is neither in the inbox nor reported by the host after this long was never written
 * (the server stopped between recording "sent" and writing it). The host ticks every minute and reports a request the
 * moment it takes it, so three minutes is well past any real pick-up.
 */
export const LOST_SEND_MS = 3 * 60_000;

export type WaitPhase = "waiting" | "sent" | "window" | "handover";
/** What the machine looked like at the last pass: what the owner's card and Settings show. */
export type Quiet = {
  ready: boolean;
  runs: number;
  checks: number;
  /**
   * BOS-3116: merges waiting on the git host's CI right now, when there are any. They use no check slot and no machine, so
   * they are never a reason in `why`, never hold the update, and are left out of the reading when there are none; the
   * owner's line shows them beside the running checks so a line waiting on GitHub does not look idle.
   */
  ciWaiting?: number;
  freeMb: number | null;
  needMb: number | null;
  /** Why it is not quiet yet, in plain words; empty when ready. */
  why: string[];
  /** The host doesn't report memory (an older deployer): only runs and checks are tested. */
  memoryUnknown?: boolean;
  /**
   * Memory is short mainly because the running server itself uses far more than a freshly started one (a leak, as on
   * 7 Nov at 17.5 GB): with the live server at fresh size there would be room. The update is what fixes that, so the
   * card says so and recommends updating now. Set only when memory is the shortage.
   */
  serverIsShortage?: { liveMb: number; freshMb: number };
  at: string;
};
export type DeployWait = {
  /** The approved self-deploy decision; it is also the request id the host reports back in status.json. */
  decisionId: string;
  commit: string;
  fromCommit: string;
  approvedAt: string;
  phase: WaitPhase;
  /** When the owner is asked (waiting, or sent while the host holds the request). Moves on with "Keep waiting". */
  deadline: string;
  minutes: number;
  /** "approve": Boss Man sends the request when quiet. "hand": a hand-applied update; nothing is sent, the owner is told when it is quiet. */
  origin: "approve" | "hand";
  override?: boolean;
  /** The owner pressed the combined button (BOS-1086): the runner update follows this deploy. */
  thenRunners?: boolean;
  sentAt?: string;
  /** BOS-2058: when the CEO was woken because this wait ran past its expected end (once per wait). */
  ceoWokenAt?: string;
  windowUntil?: string;
  handoverSince?: string;
  quiet?: Quiet;
  /** BOS-2862: opened by the wait itself for a server trial the host reported with no wait row (see adoptTrial). */
  adopted?: boolean;
  /**
   * BOS-4330: who or what started this update, in plain words ("the owner (alex) with Deploy on the update card for 996d01a4").
   * Shown on the merge queue banner and kept on the hold record. On 16 Dec a hold began at 17:42 that the owner did not
   * recognise, and nothing on screen or in holdRecords said what started it.
   */
  startedBy?: string;
};

/** BOS-4330: the words a wait gives when the caller named nobody (an older caller, a test). */
export function startedByWords(origin: "approve" | "hand", by?: string | null, via?: string | null, commit?: string): string {
  const who = by && by !== "the owner" ? `the owner (${by})` : "the owner";
  if (via) return `${who}, ${via}`;
  return `${who} with ${origin === "hand" ? `"${QUIET_FIRST}" on the to-do to apply ${commit ? short(commit) : "the update"} by hand` : `Deploy on the update card${commit ? ` for ${short(commit)}` : ""}`}`;
}

/** BOS-2862: the last server deploy whose trial already had its hold (`<to_commit>@<ended>`), so a lifted hold isn't opened again. */
export const TRIAL_SEEN_KEY = "deploy_wait_trial_seen";
const trialKey = (s: DeployStatus) => `${s.to_commit}@${s.ended}`;

export type DeployWaitDeps = {
  headroom: () => Promise<Headroom | null>;
  /** Merge checks running now, on both paths: the in-memory merge gate and the server-owned check queue. */
  checksRunning: () => Promise<number>;
  /**
   * BOS-3116: merges waiting on the git host's CI now. They use no check slot and no machine, so they are never added to
   * `why` and never hold the update; the owner's line reads this to show them beside the running checks, so a line
   * waiting on GitHub does not look idle. Absent: 0.
   */
  ciWaiting?: () => Promise<number>;
  /** Runs going now, across every company. */
  openRuns: () => Promise<number>;
  send: (ctx: { target: "server"; commit: string }, decisionId: string, opts: { override?: boolean; thenRunners?: boolean }) => Promise<unknown>;
  takeBack: (decisionId: string) => Promise<boolean>;
  /** Our own request (by id) is still in the host's inbox. */
  requestWaiting: (decisionId: string) => Promise<boolean>;
  status: () => Promise<DeployStatus | null>;
  /** BOS-5101: the host's last "already handled" replay refusal, which status() leaves out (it is not a run's result). */
  replay?: () => Promise<DeployStatus | null>;
  /** BOS-5101: whether the live server already contains this commit (self-deploy's serverAlreadyHas). Absent: exact match with available().deployed. */
  serverHasCommit?: (commit: string) => Promise<boolean>;
  available: () => Promise<Available | null>;
  /** When the update's standby window ends, if one is running (self-deploy's runner-due row). */
  trialUntil: () => Promise<string | null>;
  runnerCardOpen: () => Promise<boolean>;
  /** The runner update's full hold (maintenance.ts) is on: it takes over from here. */
  drainOn: () => Promise<boolean>;
  notify: (n: NotifyInput) => Promise<unknown>;
  /** BOS-1805: tells the CEO an owner's approved update was not sent (self-deploy's tellCeo); absent in tests that don't need it. */
  tellCeo?: (note: string, ownerCard?: () => Promise<boolean>) => Promise<unknown>;
  /** BOS-2058: wakes the CEO (the reply lane, which an update's hold never holds) when a wait runs past its expected end. */
  wakeCeo?: (note: string, owner?: { dedupeKey: string; question: string }) => Promise<unknown>;
  /** The hold lifted: start parked checks and held runs now rather than at their next poll. */
  released?: () => Promise<unknown> | unknown;
  quietRuns?: number;
  now?: () => Date;
  log?: (msg: string) => void;
};

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const short = (sha: string) => sha.slice(0, 8);
const gb = (mb: number) => `${(mb / 1024).toFixed(1)} GB`;

export function deployWaitService(db: Db, deps: DeployWaitDeps) {
  const now = deps.now ?? (() => new Date());
  const quietRuns = deps.quietRuns ?? envQuietRuns();

  async function get(): Promise<DeployWait | null> {
    const [row] = await db.select().from(settings).where(eq(settings.key, DEPLOY_WAIT_KEY));
    return (row?.value as DeployWait | undefined) ?? null;
  }
  // BOS-4330: every server update wait keeps a hold record (update_holds, kind "server") from its start to its end, saying
  // who or what started it; before, only the runner drain wrote one, so server_status holdRecords had no row for this hold.
  const history = updateHoldHistory(db, now, deps.log);
  const holdReason = (w: DeployWait) => `server update to ${short(w.commit)}, started by ${w.startedBy ?? (w.adopted ? "the host deployer (an update put live with no wait)" : startedByWords(w.origin, null, null, w.commit))}`;
  const saveRaw = (w: DeployWait) => db.insert(settings).values({ key: DEPLOY_WAIT_KEY, value: w }).onConflictDoUpdate({ target: settings.key, set: { value: w } });
  /** Saves the wait and keeps its hold record in step: created on the first save, its end time moved with each phase. */
  const save = async (w: DeployWait) => {
    await saveRaw(w);
    const stage = serverWaitOf(w);
    await history.upsert({ kind: SERVER_HOLD_KIND, reason: holdReason(w), since: w.approvedAt, deadline: stage?.endsAt ?? w.deadline, minutes: stage ? WAIT_RULES[stage.kind].endMin : w.minutes });
    const phase = w.phase === "sent" ? `Sent to the host${w.override ? " without waiting for a quiet machine" : ""}` : w.phase === "window" ? `Live; trial until ${(w.windowUntil ?? "").slice(11, 16)} UTC` : w.phase === "handover" ? "Trial over; handing over to the runner update" : "Waiting for a quiet machine";
    await history.event(w.approvedAt, phase);
  };

  async function withdrawCards() {
    const open = await db
      .select({ id: decisions.id, companyId: decisions.companyId })
      .from(decisions)
      .where(and(eq(decisions.status, "open"), sql`${decisions.context}->>'type' = 'deploy_wait'`));
    for (const d of open) {
      const [closed] = await db.update(decisions).set({ status: "withdrawn", answeredAt: now(), dedupeKey: null }).where(and(eq(decisions.id, d.id), eq(decisions.status, "open"))).returning({ id: decisions.id });
      await markDecisionNotificationRead(db, d.id);
      if (closed) await notifyCeoPlansCardClosed(db, d.companyId, d.id, { how: "closed by Boss Man", detail: "the deploy wait ended" });
    }
  }

  /** Ends the wait: the row goes, any open card goes, and what was parked starts again. `note` is only for ends self-deploy doesn't report itself. */
  // `why` is read by the owner (Settings → Server and runner → Updates, "Earlier waits for work to finish"): plain words, a
  // capital first, never a wait's or a result's internal name.
  async function end(why: string, note?: Omit<NotifyInput, "companyId" | "link"> & { companyId?: string | null }, ok = note?.level !== "page") {
    const was = await get();
    await db.delete(settings).where(eq(settings.key, DEPLOY_WAIT_KEY));
    if (was?.approvedAt) await history.close(was.approvedAt, { ok, title: why, body: note ? `${note.title}. ${note.body}` : "", kind: SERVER_HOLD_KIND, reason: holdReason(was) });
    await withdrawCards();
    deps.log?.(`deploy wait ended: ${why}`);
    if (note) await deps.notify({ companyId: null, link: "#/settings", ...note });
    await Promise.resolve(deps.released?.()).catch((err) => deps.log?.(`deploy wait: restarting parked work failed: ${(err as Error).message}`));
  }

  /** Is the machine quiet enough for an update? Stale or missing reports are handled as the plan says. */
  async function measure(): Promise<Quiet> {
    // BOS-3116: read beside the others for the owner's line only; it is never pushed into `why`, because GitHub waits use no machine.
    const [h, checks, runs, ciWaiting] = await Promise.all([deps.headroom(), deps.checksRunning(), deps.openRuns(), (deps.ciWaiting ?? (async () => 0))().catch(() => 0)]);
    const t = now();
    const why: string[] = [];
    let freeMb: number | null = null;
    let needMb: number | null = null;
    let memoryUnknown = false;
    let serverIsShortage: Quiet["serverIsShortage"];
    if (!h) memoryUnknown = true; // an older deployer: memory isn't tested, runs and checks still are
    else {
      const age = t.getTime() - Date.parse(h.writtenAt);
      if (!Number.isFinite(age) || age > HEADROOM_STALE_MS) why.push(`the machine hasn't reported for ${Number.isFinite(age) ? Math.round(age / 60_000) : "?"} min (is the host deployer's cron job running?)`);
      else if (h.availableMb === undefined || h.needMb === undefined) memoryUnknown = true;
      else {
        freeMb = h.availableMb;
        needMb = h.needMb;
        if (freeMb < needMb) {
          const live = h.liveServerMb;
          const fresh = h.newServerMb;
          // The running server's extra over a fresh one would cover the shortage: the server itself is what is short.
          if (live !== undefined && fresh !== undefined && fresh > 0 && live > fresh && freeMb + (live - fresh) >= needMb) {
            serverIsShortage = { liveMb: live, freshMb: fresh };
            why.push(`${gb(freeMb)} of memory is free and the update needs ${gb(needMb)}, mostly because the running server itself uses ${gb(live)} where a freshly started one needs about ${gb(fresh)}`);
          } else why.push(`${gb(freeMb)} of memory is free and the update needs ${gb(needMb)}`);
        }
      }
    }
    if (checks > 0) why.push(`${checks} merge check${checks === 1 ? " is" : "s are"} running`);
    if (runs > quietRuns) why.push(`${runs} runs are going (the update waits for ${quietRuns} or fewer)`);
    return { ready: why.length === 0, runs, checks, ...(ciWaiting > 0 ? { ciWaiting } : {}), freeMb, needMb, why, ...(memoryUnknown ? { memoryUnknown } : {}), ...(serverIsShortage ? { serverIsShortage } : {}), at: t.toISOString() };
  }

  /** A hand-applied update: the owner's to-do shows how quiet the machine is, so they know when to apply it. */
  async function markTodo(w: DeployWait, q: Quiet) {
    if (w.origin !== "hand") return;
    const [todo] = await db.select({ id: decisions.id, context: decisions.context }).from(decisions).where(and(eq(decisions.dedupeKey, `owner-todo:self-deploy:${w.commit}`), eq(decisions.status, "open")));
    if (!todo) return;
    const { memoryUnknown: _m, ...quiet } = q;
    await db.update(decisions).set({ context: { ...(todo.context as object), quiet } }).where(eq(decisions.id, todo.id));
  }

  /** BOS-3461: the card goes to the company the owner chose to look after this server (the oldest by default). */
  async function homeCompany() {
    return serverCompany(db, { notify: deps.notify });
  }

  /** One card per deadline. Its key names the deadline, so "Keep waiting" earns a new card at the next one, and a restart none. */
  async function ask(w: DeployWait, q: Quiet, hostHolding: boolean) {
    const companyId = await homeCompany();
    if (!companyId) return;
    const busy = q.why.length ? q.why.join("; ") : "it isn't quiet yet";
    const mem = q.memoryUnknown ? " Memory isn't reported by this machine's host deployer, so only runs and checks are counted." : "";
    const hand = w.origin === "hand";
    const where = hostHolding
      ? `The update to ${short(w.commit)} was handed to the machine, but the machine is holding it because memory is short: ${busy}.`
      : `The update to ${short(w.commit)} has waited ${w.minutes} minutes for the machine to be quiet: ${busy}.`;
    // BOS-4330: the wait ends at its own time whatever is answered (step below), so the card and its first option name that
    // time. The words hold whether or not memory changes after the card is raised, since the card is not rewritten.
    const endsAt = serverWaitOf(w)?.endsAt ?? w.deadline;
    const until = `${endsAt.slice(11, 16)} UTC`;
    const ending = hostHolding
      ? `If you don't answer and the machine is still holding it at ${until}, the update is taken back and not sent.`
      : hand
        ? `If you don't answer, Boss Man stops making room at ${until}; you can still apply the update by hand after that.`
        : `If you don't answer, the update goes ahead by itself at ${until}, unless the machine is then short of memory or not reporting: in that case it is not sent.`;
    const keep = KEEP_WAITING_UNTIL(until);
    // A hand-applied update is never sent by Boss Man, so there is nothing to "update now": the owner can apply it anyway from the to-do.
    const options = hand ? [keep, CANCEL_UPDATE] : [keep, UPDATE_NOW_ANYWAY, CANCEL_UPDATE];
    // The running server itself is what uses the memory (a leak): waiting won't free it, the update will. Say so, and recommend it.
    const leak = q.serverIsShortage;
    const choice = leak
      ? hand
        ? `The running server uses ${gb(leak.liveMb)}, where a freshly started one needs about ${gb(leak.freshMb)}, so waiting won't free the memory; applying the update replaces it. Keep waiting, or stop waiting and apply the update by hand?`
        : `The running server uses ${gb(leak.liveMb)}, where a freshly started one needs about ${gb(leak.freshMb)}, so waiting won't free the memory; the update replaces it (the old copy stops when the trial ends). Keep waiting, update now, or cancel the update?`
      : hand
        ? `Keep waiting, or stop waiting (this lifts the hold; you can still apply the update by hand, at the risk of running short of memory)?`
        : `Keep waiting, update now anyway (it may run short of memory and be switched back), or cancel the update?`;
    // For a hand-applied update, "stop waiting" is the cancel option: it lifts the hold so the owner can apply it.
    const recommended = leak ? (hand ? CANCEL_UPDATE : UPDATE_NOW_ANYWAY) : options[0]!;
    const why = leak
      ? hand
        ? "waiting won't free the memory. Cancelling only lifts the hold, so you can apply the update by hand"
        : "waiting won't free the memory, because the running server is what uses it; the update replaces it"
      : "the safe choice. Boss Man stays on the version it runs now, and updating while the machine is busy could fail";
    await db
      .insert(decisions)
      .values({
        companyId,
        kind: "approval",
        // The owner's own choice (keep waiting, update now, cancel), so it goes to them.
        tier: "owner",
        question: `${where}${mem} ${choice} ${ending} Meanwhile new merge checks wait and at most ${quietRuns} runs go at once.`,
        options,
        recommendedOption: recommended,
        recommendedWhy: why,
        dedupeKey: `deploy-wait:${w.approvedAt}:${w.deadline}`,
        context: { type: "deploy_wait", approvedAt: w.approvedAt },
      })
      .onConflictDoNothing();
  }

  async function sendNow(w: DeployWait, override: boolean): Promise<DeployWait> {
    const t = now();
    // The host may hold it for memory: the owner is asked again a full wait after it was sent, not at once.
    const next: DeployWait = { ...w, phase: "sent", sentAt: t.toISOString(), deadline: new Date(t.getTime() + w.minutes * 60_000).toISOString(), ...(override ? { override } : {}) };
    // "sent" is recorded before the request is written (Freddy): a stop after the write must not leave "waiting"
    // behind, or the next pass would send the same id again and the host would refuse it as "already handled"
    // (BOS-5101: that refusal no longer overwrites the real result, but a duplicate request is still waste).
    // A stop before the write is found by the sent phase (LOST_SEND_MS) and goes back to waiting.
    await save(next);
    try {
      await deps.send({ target: "server", commit: w.commit }, w.decisionId, { override, thenRunners: w.thenRunners });
    } catch (err) {
      await save(w);
      throw err;
    }
    return next;
  }

  const markSeen = (s: DeployStatus | null) =>
    s?.target === "server" && s.result === "deployed"
      ? db.insert(settings).values({ key: TRIAL_SEEN_KEY, value: trialKey(s) }).onConflictDoUpdate({ target: settings.key, set: { value: trialKey(s) } })
      : undefined;

  /** After the host reports this request deployed: the standby window, or (a single server, no window) done. */
  async function afterDeployed(w: DeployWait) {
    const until = await deps.trialUntil();
    if (until && Date.parse(until) > now().getTime()) {
      await save({ ...w, phase: "window", windowUntil: until });
      await markSeen(await deps.status());
    } else await end("The update went live, with no trial");
  }

  /**
   * BOS-4330: who started an update that went live with no wait row (adoptTrial below). An approval sent later by
   * releaseHeldServer, or one whose wait had ended, comes from an answered update card, whose id is the request id the host
   * reports back: the hold names that approval. "The host deployer" stands only for an update with no such card.
   */
  async function adoptedBy(s: DeployStatus): Promise<string> {
    const [card] = UUID.test(s.id)
      ? await db
          .select({ context: decisions.context })
          .from(decisions)
          .where(and(eq(decisions.id, s.id), eq(decisions.status, "answered"), inArray(decisions.answer, [DEPLOY, DEPLOY_AND_RUNNERS]), sql`${decisions.context}->>'type' = 'self_deploy'`, sql`${decisions.context}->>'target' = 'server'`))
      : [];
    if (!card) return `the host deployer, which put ${short(s.to_commit)} live while no wait was on; Boss Man opened this trial hold itself`;
    const commit = (card.context as { commit?: string }).commit;
    return `${startedByWords("approve", null, null, commit)}; no wait was on when it went live, so Boss Man opened this trial hold itself`;
  }

  /**
   * BOS-2862: a server update the host put live, in its trial, with no wait row. Only an update that went through
   * begin() had a row, so any other way in had no trial hold at all: on 28 Nov e071cf14 went live by the host deployer
   * and three merge checks restarted on the company runner 35 to 50 s after the takeover. Ways in with no row: an
   * approval held behind a runner update and sent later by self-deploy (releaseHeldServer), an approval whose row had
   * ended (the build ran past its 45 minutes), or a request written to the host some other way. The hold follows the
   * host's real trial instead: the window is opened here, with the end self-deploy reports (trialUntil, which already
   * says no trial once the standby has stopped), and ends as any window does. TRIAL_SEEN_KEY keeps a hold the owner
   * lifted, or one that already ran, from being opened again for the same deploy. A by-hand update
   * (scripts/rebuild-live.sh) rebuilds the live colour in place and leaves no standby, so it has no trial to hold.
   */
  async function adoptTrial(): Promise<DeployWait | null> {
    const s = await deps.status();
    if (s?.target !== "server" || s.result !== "deployed") return null;
    const [seen] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, TRIAL_SEEN_KEY));
    if (seen?.value === trialKey(s)) return null;
    const until = await deps.trialUntil();
    if (!until || Date.parse(until) <= now().getTime()) return null;
    const live = Number.isFinite(Date.parse(s.ended)) ? s.ended : now().toISOString();
    const w: DeployWait = { decisionId: s.id || `trial:${s.to_commit}`, commit: s.to_commit, fromCommit: s.from_commit, approvedAt: live, phase: "window", deadline: until, minutes: WAIT_MINUTES, origin: "hand", windowUntil: until, adopted: true, startedBy: await adoptedBy(s) };
    await save(w);
    await markSeen(s);
    deps.log?.(`deploy wait: ${short(s.to_commit)} is live in its trial with no wait; merge checks are held until ${until}`);
    return w;
  }

  /** The wait kind a phase counts as, and when it began, for the ends in update-waits.ts. The window and hand-over have ends of their own below. */
  const stageOf = (w: DeployWait): { kind: "server-quiet" | "server-build"; since: string } | null =>
    w.phase === "waiting" ? { kind: "server-quiet", since: w.approvedAt } : w.phase === "sent" ? { kind: "server-build", since: w.sentAt ?? w.approvedAt } : null;

  const self = {
    get,

    /** The soft hold: on while a wait exists. The scheduler caps runs and the merge gates park new checks. */
    softHold: () => softHold(db, now(), quietRuns),

    /**
     * The owner approved a server update. If the machine is quiet now it is sent at once (a quiet machine never
     * waits); otherwise the wait starts and the owner is told what it waits for. A send failure throws, with no
     * wait left behind, so the decision reopens as before. // leader-only
     */
    async begin(input: { decisionId: string; commit: string; fromCommit: string; origin?: "approve" | "hand"; thenRunners?: boolean; /** BOS-4330: who answered, as the answer path knows it (the owner's username), and from where. */ by?: string | null; via?: string | null }): Promise<DeployWait> {
      const startedBy = startedByWords(input.origin ?? "approve", input.by, input.via, input.commit);
      const have = await get();
      if (have) {
        if (have.decisionId === input.decisionId) return have;
        // BOS-1805: a second approval used to be dropped here without a word (the card read "Deploy", nothing was sent).
        // An earlier approval still waiting for quiet is replaced by this newer one: it keeps its place in the wait, and
        // the host deploys the newest checked commit from the approved one either way (BOS-753).
        if (have.phase === "waiting" && have.origin === "approve" && (input.origin ?? "approve") === "approve") {
          const next: DeployWait = { ...have, decisionId: input.decisionId, commit: input.commit, fromCommit: input.fromCommit, startedBy: `${startedBy} (it replaced the waiting approval for ${short(have.commit)})`, ...(have.thenRunners || input.thenRunners ? { thenRunners: true } : {}) };
          await save(next);
          // The first approval's own words go in the record once; nested in startedBy they grew with every replacement.
          if (have.startedBy) await history.event(have.approvedAt, `Replaced by a newer approval for ${short(input.commit)}; before it: ${have.startedBy}`);
          await stampCardEnd(db, have.decisionId, { result: "replaced", message: `Replaced by a newer approval for ${short(input.commit)}`, by: input.decisionId }, now());
          deps.log?.(`deploy wait: approval for ${short(input.commit)} replaces the waiting one for ${short(have.commit)}`);
          return next;
        }
        // Anything further along can't take a second update now: the answer is refused with the reason, so the card
        // stays open and the owner reads why at once.
        const where = have.phase === "sent" ? "is with the host now" : have.phase === "waiting" ? "is waiting for you to apply it by hand" : "is live and on trial; the host takes no other update until the trial ends";
        throw new AnswerError(`Not sent: the update to ${short(have.commit)} ${where}. Boss Man takes one server update at a time, so this card stays open: answer it again once that one has finished (Settings → Server and runner → Updates shows it).`);
      }
      const t = now();
      const w: DeployWait = { decisionId: input.decisionId, commit: input.commit, fromCommit: input.fromCommit, approvedAt: t.toISOString(), phase: "waiting", deadline: new Date(t.getTime() + WAIT_MINUTES * 60_000).toISOString(), minutes: WAIT_MINUTES, origin: input.origin ?? "approve", startedBy, ...(input.thenRunners ? { thenRunners: true } : {}) };
      const q = await measure();
      if (q.ready && w.origin === "approve") {
        await save({ ...w, quiet: q });
        try {
          return await sendNow({ ...w, quiet: q }, false);
        } catch (err) {
          await db.delete(settings).where(eq(settings.key, DEPLOY_WAIT_KEY));
          await history.close(w.approvedAt, { ok: false, title: "Not sent: the request could not be written for the host", body: (err as Error).message, kind: SERVER_HOLD_KIND, reason: holdReason(w) });
          throw err;
        }
      }
      await save({ ...w, quiet: q });
      await markTodo(w, q);
      if (w.origin === "approve")
        await deps.notify({
          companyId: null,
          level: "note",
          title: `Update to ${short(w.commit)} is waiting for a quiet machine`,
          body: `Right now ${q.why.join("; ")}. It starts by itself once the machine is quiet. Meanwhile new merge checks wait and at most ${quietRuns} runs go at once. If it is still waiting after ${WAIT_MINUTES} minutes you will be asked.`,
          link: "#/settings",
        });
      return { ...w, quiet: q };
    },

    /** One pass, every few seconds. // leader-only */
    async step(): Promise<DeployWait | null> {
      let w = await get();
      if (!w) {
        // BOS-4330: no wait, so a server hold record still open lost its end (the row went another way): close it.
        await history.closeOrphans("server");
        return adoptTrial();
      }
      const t = now();
      // BOS-2058: every phase has its own end (update-waits.ts), not one 3-hour cap that threw the update away. Past the
      // expected end the CEO is woken once (never the owner); past the end the update goes ahead, or, where going ahead is
      // not safe (memory really is short, or a request the host holds), the hold lifts and the CEO is told.
      let stage = stageOf(w);
      if (stage?.kind === "server-build") {
        // A request the host has already deployed (or switched back) is handled by the sent phase below, not cut off here.
        const s = await deps.status();
        if (s?.id === w.decisionId && s.result !== "running") stage = null;
      }
      if (stage) {
        const rule = WAIT_RULES[stage.kind];
        const aged = (t.getTime() - Date.parse(stage.since)) / 60_000;
        if (aged >= rule.expectedMin && !w.ceoWokenAt && deps.wakeCeo) {
          w = { ...w, ceoWokenAt: t.toISOString() };
          await save(w);
          // BOS-4330: only an approved update goes ahead by itself, and only with enough memory; one applied by hand never does.
          const at = `${new Date(Date.parse(stage.since) + rule.endMin * 60_000).toISOString().slice(11, 16)} UTC`;
          const whyPart = w.quiet?.why.length ? ` (${w.quiet.why.join("; ")})` : "";
          const how = quietWaitEnd(w);
          const ends =
            how === "go-ahead"
              ? `It goes ahead by itself at ${at}.`
              : how === "if-memory"
                ? `At ${at} it goes ahead only if the machine reports enough free memory; if not, it is not sent and the hold is lifted.`
                : how === "by-hand"
                  ? `The owner applies it by hand; if it hasn't been applied by ${at}, the hold is lifted.`
                  : `It gives up and lifts its hold at ${at}.`;
          const ownerEnds =
            how === "by-hand"
              ? `You apply it by hand; if it hasn't been applied by ${at}, the hold is lifted.`
              : ends;
          await deps.wakeCeo(
            `The server update to ${short(w.commit)} has waited ${Math.round(aged)} minutes for ${rule.words}${whyPart}. ${ends} You don't need to do anything; look only if it is still waiting after that.`,
            {
              dedupeKey: `deploy-wait-overdue:${w.decisionId}:${stage.kind}`,
              question: `The server update to ${short(w.commit)} has waited ${Math.round(aged)} minutes for ${rule.words}${whyPart}. ${ownerEnds} You don't need to do anything unless it is still waiting after that. No agent checked this first because “Update and host alerts” is set to “Straight to me”.`,
            },
          ).catch((err) => deps.log?.(`deploy wait: waking the CEO failed: ${(err as Error).message}`));
        }
        if (aged >= rule.endMin) {
          if (w.phase === "waiting" && w.origin === "approve") {
            const q = await measure();
            // Going ahead is safe unless memory is what is short (the update builds a second server beside the live one, 3 Nov).
            if (!memoryInTheWay(q.why)) {
              deps.log?.(`deploy wait: ${Math.round(aged)} min with checks or runs still going: sending the update now`);
              await deps.notify({ companyId: null, level: "note", title: `Update to ${short(w.commit)} is going ahead`, body: `It waited ${rule.endMin} minutes for the machine to be quiet. Memory is fine, so it is sent now; merge checks that were still going start again afterwards.`, link: "#/settings" });
              return sendNow({ ...w, quiet: q }, true);
            }
          }
          // A request the host is still holding for memory is taken back too (Freddy): left in the inbox it would start
          // later on a busy machine, with no hold and no warning. One the host has already taken goes ahead as reported.
          const unsent = w.origin === "approve" && (w.phase === "waiting" || (w.phase === "sent" && (await deps.takeBack(w.decisionId))));
          if (unsent) await stampCardEnd(db, w.decisionId, { result: "not_sent", message: `Not sent: the machine was short of memory after ${rule.endMin} minutes of waiting` }, t);
          const unsentCompanyId = unsent ? await homeCompany() : null;
          const straightUpdate = unsentCompanyId ? await isStraightToOwner(db, unsentCompanyId, "update_alerts") : false;
          const unsentWhy = (w.quiet?.why ?? []).join("; ") || "no reason recorded";
          const unsentCardQuestion = `The server update to ${short(w.commit)} waited ${rule.endMin} minutes for ${rule.words} and was not sent because the machine is short of memory (${unsentWhy}). Merge checks and runs are back to normal. Approve it again from Settings → Server and runner → Updates when the machine is quieter, or check what is using the memory. No agent checked this first because “Update and host alerts” is set to “Straight to me”.`;
          const unsentDecisionId = w.decisionId;
          const unsentCardId = unsent && straightUpdate && unsentCompanyId ? await raiseStraightCard(db, { companyId: unsentCompanyId, dedupeKey: `deploy-unsent:${unsentDecisionId}`, question: unsentCardQuestion }) : null;
          await end(unsent ? `Not sent: the machine was still short of memory after ${rule.endMin} minutes` : `Stopped holding work back after ${rule.endMin} minutes of waiting for ${rule.words}`, {
            level: "page",
            title: `Update wait stopped after ${rule.endMin} minutes`,
            body: unsent
              ? `The update to ${short(w.commit)} waited ${rule.endMin} minutes for ${rule.words} and was not sent, because the machine is short of memory. Merge checks and runs are back to normal. Approve it again from Settings → Server and runner → Updates when the machine is quieter, or look at what uses the memory.`
              : `The update to ${short(w.commit)} kept merge checks and runs held back for ${rule.endMin} minutes (${rule.words}), which is long enough, so the hold was lifted. Check Settings → Server and runner → Updates for how the update went.`,
            ...(unsentCardId ? { decisionId: unsentCardId, companyId: unsentCompanyId } : {}),
          });
          // BOS-1805: an approval that was never sent leaves the server as it was: the CEO hears it too, with the reason.
          if (unsent) {
            await deps.tellCeo?.(
              `The owner's approved server update to ${short(w.commit)} was not sent: it waited ${rule.endMin} minutes for ${rule.words} and the machine is short of memory (${unsentWhy}). The live server is unchanged. Find what uses the memory, then tell the owner when to approve it again.`,
              async () => {
                if (unsentCardId) return true;
                if (!unsentCompanyId) return false;
                return !!(await raiseStraightCard(db, { companyId: unsentCompanyId, dedupeKey: `deploy-unsent:${unsentDecisionId}`, question: unsentCardQuestion }));
              },
            ).catch((err) => deps.log?.(`deploy wait: telling the CEO failed: ${(err as Error).message}`));
          }
          return null;
        }
      }

      if (w.phase === "waiting") {
        const a = await deps.available();
        // BOS-1805: main moving on no longer voids the approval. It did before BOS-753, when the host only deployed the
        // pinned commit; since then the request names the approved commit and the host deploys the newest checked commit
        // on main from it, which is what the card promises. The lapse (with only a quiet note) is what threw away the
        // owner's 18 Nov 14:37 "Deploy": a busy machine waited, BOS-1762 reached main, and nothing was ever sent.
        if (w.origin === "hand" && a?.deployed && a.deployed !== w.fromCommit) {
          // The owner applied it by hand: the hold stays through the standby window, as for a sent update.
          await afterDeployed(w);
          return get();
        }
        const q = await measure();
        const wasReady = !!w.quiet?.ready;
        w = { ...w, quiet: q };
        if (q.ready && w.origin === "approve") return sendNow(w, false);
        if (q.ready && !wasReady && w.origin === "hand")
          await deps.notify({ companyId: null, level: "note", title: "Ready: the machine is quiet", body: `You can apply the update to ${short(w.commit)} by hand now. The steps are on the to-do in Decisions.`, link: "#/settings" });
        if (!q.ready && t >= new Date(w.deadline)) await ask(w, q, false);
        await save(w);
        await markTodo(w, q);
        return w;
      }

      const s = await deps.status();
      const ours = s?.id === w.decisionId;
      if (w.phase === "sent") {
        // BOS-5101: a real result for our id always answers the wait first (BOS-753: the host may deploy a newer
        // checked commit, and that update is still on trial). Only without one does a replay refusal answer it.
        if (ours && s.result === "deployed") {
          await afterDeployed(w);
          return get();
        }
        if (ours && s.result !== "running") {
          await end(`The update ${DIAGNOSIS_RESULT_WORDS[s.result]}`, undefined, s.result === "nothing_new"); // self-deploy tells the owner how it ended
          return null;
        }
        if (!ours) {
          const replayed = await deps.replay?.();
          if (replayed && replayed.id === w.decisionId) {
            // The host had already handled this request id and refused the repeat. That is not a failure, but it
            // answers the wait: never send this id again. Judge the outcome from what is live, by containment.
            const a = await deps.available();
            const live = deps.serverHasCommit
              ? await deps.serverHasCommit(w.commit)
              : !!a?.deployed && a.deployed.toLowerCase() === w.commit.toLowerCase();
            if (live) {
              await afterDeployed(w);
              return get();
            }
            deps.log?.("deploy wait: the host had already handled this request, and its commit is not live");
            await end(`The update ${DIAGNOSIS_RESULT_WORDS.nothing_new}`); // BOS-4330: the owner reads this ending
            return null;
          }
        }
        if (!ours && w.origin === "approve" && t.getTime() - Date.parse(w.sentAt ?? w.approvedAt) > LOST_SEND_MS && !(await deps.requestWaiting(w.decisionId))) {
          // Recorded as sent, yet not in the inbox and never reported by the host: the request was never written.
          // Back to waiting, so it goes out under the usual quiet test (or at once, if the owner chose Update now).
          deps.log?.(`deploy wait: the request for ${short(w.commit)} never reached the host; sending it again`);
          if (w.override) return sendNow(w, true);
          const back: DeployWait = { ...w, phase: "waiting" };
          delete back.sentAt;
          await save(back);
          return back;
        }
        if (!ours) {
          const h = await deps.headroom();
          if (h?.holding && t >= new Date(w.deadline)) {
            const q = await measure();
            await ask(w, q, true);
            await save({ ...w, quiet: q });
          }
        }
        return w;
      }

      if (w.phase === "window") {
        // An adopted window may carry a made-up id (the host's status had none): its own commit identifies it then.
        const mine = ours || (!!w.adopted && s?.target === "server" && s.to_commit === w.commit);
        if (mine && s && (s.result === "rolled_back" || s.result === "failed")) {
          await end(`The update ${DIAGNOSIS_RESULT_WORDS[s.result]} during its trial`, undefined, false);
          return null;
        }
        if (w.windowUntil && t < new Date(w.windowUntil)) return w;
        if (await deps.runnerCardOpen()) {
          const next: DeployWait = { ...w, phase: "handover", handoverSince: t.toISOString() };
          await save(next);
          return next;
        }
        await end("The update went live and its trial ended");
        return null;
      }

      // handover: the runner update's drain takes over with its full hold, or the owner put it off, or it never starts.
      if (await deps.drainOn()) await end("The update went live and its trial ended; the runner update started next");
      else if (!(await deps.runnerCardOpen())) await end("The update went live and its trial ended; no runner update was waiting any more");
      else if (t.getTime() - Date.parse(w.handoverSince ?? w.approvedAt) > HANDOVER_MS) await end("The update went live and its trial ended; the runner update didn't start within 30 minutes, so it waits on its own card");
      else return w;
      return null;
    },

    /** The owner's answer to the deadline card. // leader-only */
    async answered(answer: string) {
      const w = await get();
      if (!w) return;
      if (answer === CANCEL_UPDATE) await self.cancel();
      else if (answer === UPDATE_NOW_ANYWAY) {
        if (w.phase === "waiting" && w.origin === "approve") await sendNow(w, true);
        // Already with the host but held for memory: swap it for one with the override, under the same id. Only if
        // ours could be taken back first: one the host has already picked up must not arrive twice (it would be
        // refused as "already handled"; BOS-5101 keeps that separate from the real result).
        else if (w.phase === "sent" && (await deps.takeBack(w.decisionId))) await sendNow(w, true);
      } else await save({ ...w, deadline: new Date(now().getTime() + w.minutes * 60_000).toISOString() });
    },

    /** Cancels a waiting update: our own request is taken back if the host hasn't picked it up. // leader-only */
    async cancel(): Promise<{ cancelled: boolean; tooLate?: boolean }> {
      const w = await get();
      if (!w) return { cancelled: false };
      if (w.phase === "window" || w.phase === "handover") {
        // The update is already live: cancelling only lifts the hold early.
        await end("Hold lifted early by the owner, after the update went live", { level: "note", title: "Update hold lifted", body: `The update to ${short(w.commit)} is already live. Merge checks and runs are back to normal; the trial carries on as usual.` });
        return { cancelled: true };
      }
      // Sent and not in the inbox any more: the host has it, so it goes ahead and the hold stays until it ends.
      if (w.phase === "sent" && !(await deps.takeBack(w.decisionId))) return { cancelled: false, tooLate: true };
      if (w.origin === "hand") {
        await end("The owner stopped making room for the update", { level: "note", title: "Stopped making room for the update", body: `Merge checks and runs are back to normal. The to-do to apply the update to ${short(w.commit)} by hand is still on your queue.` });
        return { cancelled: true };
      }
      await stampCardEnd(db, w.decisionId, { result: "cancelled", message: "Cancelled by the owner before it was sent" }, now());
      await end("Cancelled by the owner", { level: "note", title: `Update to ${short(w.commit)} cancelled`, body: "Nothing was sent to the machine. Merge checks and runs are back to normal. The update is offered again in Settings → Server and runner → Updates." });
      return { cancelled: true };
    },

    /** For Settings, the merge-queue screen and the dashboard. BOS-4330: with when the step it is on ends, and how a quiet wait ends. */
    async status() {
      const w = await get();
      return w ? { on: true as const, ...w, endsAt: serverWaitOf(w)?.endsAt, endsBy: quietWaitEnd(w) } : { on: false as const };
    },
  };
  // One change at a time (Freddy): a pass reads the wait, measures, then writes it back, so a Cancel or "Keep waiting"
  // landing in between would be undone, and a cancelled update could still be sent. Everything that changes the wait
  // runs leader-only in this one process, so queueing them here is enough. Inside, answered calls the unqueued cancel.
  let chain: Promise<unknown> = Promise.resolve();
  const serial =
    <A extends unknown[], R>(fn: (...a: A) => Promise<R>) =>
    (...a: A): Promise<R> => {
      const r = chain.then(() => fn(...a));
      chain = r.catch(() => undefined);
      return r;
    };
  return { ...self, begin: serial(self.begin), step: serial(self.step), answered: serial(self.answered), cancel: serial(self.cancel) };
}
export type DeployWaitService = ReturnType<typeof deployWaitService>;
