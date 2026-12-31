// The agent fence stops being off by unspoken default (DR-049 point 3, BOS-940), and an agent run never goes
// unfenced unless the owner chose it (BOS-373, DR-047). Routine kernel or Docker updates on the same machine keep
// the owner's saved safety choice and notify them once; a different machine or a protection that was working and
// stops working always holds new tasks and asks again (BOS-5083).
//
// A company's fence mode is either the default (companies.fence_mode_chosen_at is null) or the owner's
// choice (Settings, or the cards below). Boss Man never weakens a choice on its own:
//  - a new company starts at Watch (the column default);
//  - a company at an unchosen Off whose runner can fence gets one owner card: switch to Watch, or keep Off.
//    The mode doesn't change until the owner answers (DR-041: no silent migration);
//  - a company whose runner can't fence holds its agent work (fenceHold, in the scheduler) unless the owner
//    chose Off for this machine (or deliberately chose Off while the fence was proven working), and gets one
//    owner card per episode: run agents without the fence, or keep them stopped.
// The sweep runs with the others (about once a minute), so it covers a boot as well as each runner report.
import { and, eq, isNotNull, isNull, like, notLike, sql } from "drizzle-orm";
import {
  FENCE_OFF_CONSEQUENCE,
  hasChatgptLogin,
  hostKey,
  platformFingerprint,
  SAFETY_KEEP_STOPPED,
  SAFETY_NO_PLATFORM,
  SAFETY_NOT_CHECKED,
  SAFETY_WORDS,
  safetyAskReasonLine,
  safetyCardQuestion,
  safetyRecoveredNotice,
  safetyUpdateKeptNotice,
  sameMachine,
  type PlatformReport,
  type SafetyAskReason,
  type SafetyFeature,
  type SafetyRecoveredStatus,
  type SandboxReport,
} from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { companies, decisions, notifications, runners } from "../db/schema.js";
import { record } from "./activity.js";
import { notifyCeoPlansCardClosed } from "./plan-refs.js";

export const FENCE_TO_WATCH = "Switch to Watch";
export const FENCE_KEEP_OFF = "Keep Off";
export const FENCE_RUN_UNFENCED = SAFETY_WORDS.fence.runLabel;
export const FENCE_KEEP_STOPPED = SAFETY_KEEP_STOPPED;

/** Error thrown when an owner safety choice cannot be saved safely (e.g. runner hasn't reported its machine yet). */
export class SafetyChoiceError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export type SafetyNotify = (n: { companyId: string; agentId: null; level: "flag"; title: string; body: string; link: string }) => Promise<unknown>;

/** One card per company, ever: an answered or withdrawn card keeps its key, so it is never raised again. */
export const fenceCardKey = (companyId: string) => `fence-default:${companyId}`;
/** One card per episode of a runner that can't fence: the key is let go once the episode ends, so a later one asks again. */
export const fenceUnavailableKey = (companyId: string) => `fence-unavailable:${companyId}`;

const isAskReason = (v: string | null | undefined): SafetyAskReason | null =>
  v === "different_machine" || v === "stopped_working" || v === "platform_changed_no_host_id" ? v : null;

const isFenceWorkingLevel = (level: string | null | undefined) => level === "full" || level === "partial";

/** A card left open from before BOS-5076 is one long paragraph, or an open card may need an updated ask-again lead line. */
async function rewordOpenCard(db: Db, key: string, question: string, askLine: string | null) {
  await db.update(decisions).set({ question }).where(and(eq(decisions.dedupeKey, key), eq(decisions.status, "open"), notLike(decisions.question, "Agents can't start:%")));
  if (askLine) {
    await db.update(decisions).set({ question }).where(and(eq(decisions.dedupeKey, key), eq(decisions.status, "open"), notLike(decisions.question, `%${askLine}%`)));
  }
}

/** A wake's waiting status while the fence holds its company's agent work (BOS-373). Not a wake reason. */
export const FENCE_HELD = "held: this runner can't fence agents, and the owner hasn't chosen to run them without the fence";

export type FenceChoiceRow = {
  fenceMode: string;
  fenceModeChosenAt: Date | null;
  fenceOffWhileWorking?: boolean;
  fenceOffHostId?: string | null;
  fenceOffFingerprint?: string | null;
};

export type GuardChoiceRow = {
  guardOffChosenAt: Date | null;
  guardOffHostId?: string | null;
  guardOffFingerprint?: string | null;
};

/** Single source of truth: whether the owner's fence-off choice applies on this runner's platform (BOS-5083). */
export function isFenceChosenOff(c: FenceChoiceRow, platform: PlatformReport | null | undefined): boolean {
  if (c.fenceMode !== "off" || !c.fenceModeChosenAt) return false;
  if (c.fenceOffWhileWorking) return true;
  return sameMachine(c.fenceOffHostId, c.fenceOffFingerprint, platform);
}

/** Single source of truth: whether the owner's network-guard-off choice applies on this runner's platform (BOS-5083). */
export function isGuardChosenOff(c: GuardChoiceRow, platform: PlatformReport | null | undefined): boolean {
  if (!c.guardOffChosenAt) return false;
  return sameMachine(c.guardOffHostId, c.guardOffFingerprint, platform);
}

/**
 * Whether a company's agent runs must wait for the fence (BOS-373, DR-047, BOS-5083): its runner's own self-test reported it
 * can't fence, and the owner didn't choose Off for this machine (or deliberately Off while the fence was proven working).
 * A runner that hasn't reported yet isn't held here: holding unproven runners is DR-049's gate (BOS-938).
 * Board-tools-only runs (owner chat, the PA) are the caller's exception.
 */
export function fenceHold(c: FenceChoiceRow, level: string | null | undefined, platformOrFingerprint: PlatformReport | string | null = null): string | null {
  if (level !== "unavailable") return null;
  if (typeof platformOrFingerprint === "string") {
    if (c.fenceMode === "off" && c.fenceModeChosenAt && (c.fenceOffWhileWorking || (c.fenceOffFingerprint != null && c.fenceOffFingerprint === platformOrFingerprint))) return null;
    return FENCE_HELD;
  }
  return isFenceChosenOff(c, platformOrFingerprint) ? null : FENCE_HELD;
}

/** A wake's waiting status while the network guard isn't proven on (DR-049 point 1). */
export const GUARD_HELD = "held: this runner can't keep agents off your home network, and the owner hasn't chosen to run them without the network guard";
/** ... while the runner hasn't sent (or has stopped sending) its safety report, so nothing is proven. */
export const UNPROVEN_HELD = "held: this runner hasn't proven its safety features (fence and network guard) yet";
/** The runner re-reports every 5 minutes; a report older than this is no longer proof. */
export const REPORT_STALE_MS = 15 * 60_000;

export type HoldCompany = FenceChoiceRow &
  GuardChoiceRow & {
    fenceOffFingerprint: string | null;
    guardOffFingerprint: string | null;
  };

/**
 * The one gate for every agent run (DR-049 point 1, BOS-938, BOS-5083): why a company's agent work must wait, or null.
 * A run starts only when the runner's latest report proves the fence works (partial or full, unless the owner chose Off
 * for this machine or while working) and the network guard is on (unless the owner chose to run without it for this
 * machine). requireProof is off only in tests that don't build a runner report; the server's main.ts turns it on.
 */
export function agentHold(c: HoldCompany, sandbox: SandboxReport | null, checkedAt: Date | null, o: { requireProof: boolean; now: Date }): string | null {
  const fence = fenceHold(c, sandbox?.level, sandbox?.platform ?? null);
  if (fence) return fence;
  if (!o.requireProof) return null;
  if (!sandbox || !checkedAt || o.now.getTime() - checkedAt.getTime() > REPORT_STALE_MS) return UNPROVEN_HELD;
  if (sandbox.guard?.state === "on") return null;
  return isGuardChosenOff(c, sandbox.platform) ? null : GUARD_HELD;
}

/** Fixed lock order (companies -> runners FOR NO KEY UPDATE) shared by recordSandbox and every owner safety-choice writer (BOS-5083). */
async function lockCompanyAndRunner(tx: Db, companyId: string) {
  const [company] = await tx.select().from(companies).where(eq(companies.id, companyId)).for("no key update");
  if (!company) return null;
  const [runner] = await tx.select().from(runners).where(eq(runners.companyId, companyId)).for("no key update");
  return { company, runner: runner ?? null };
}

type ClosedCard = { companyId: string; decisionId: string; note: string };

async function notifyClosedCards(db: Db, closed: ClosedCard[]) {
  for (const c of closed) await notifyCeoPlansCardClosed(db, c.companyId, c.decisionId, { how: "closed by Boss Man", detail: c.note });
}

/** Withdraws a safety card's open row and lets its key go inside an existing transaction; caller runs notifyClosedCards post-commit. */
async function withdrawSafetyCardTx(tx: Db, companyId: string, key: string, now: Date, note: string, closed: ClosedCard[]): Promise<number> {
  const withdrawn = { by: "system", note, at: now.toISOString() };
  const open = await tx
    .update(decisions)
    .set({ status: "withdrawn", answeredAt: now, dedupeKey: null, context: sql`${decisions.context} || ${JSON.stringify({ withdrawn })}::jsonb` })
    .where(and(eq(decisions.dedupeKey, key), eq(decisions.status, "open")))
    .returning({ id: decisions.id });
  for (const r of open) {
    await tx.update(notifications).set({ readAt: now }).where(and(eq(notifications.decisionId, r.id), isNull(notifications.readAt)));
    closed.push({ companyId, decisionId: r.id, note });
  }
  await tx.update(decisions).set({ dedupeKey: null }).where(eq(decisions.dedupeKey, key));
  return open.length;
}

/** Withdraws a safety card's open row and lets its key go. What the owner chose is left as it is. */
async function withdrawSafetyCard(db: Db, companyId: string, key: string, now: Date, note: string): Promise<number> {
  const closed: ClosedCard[] = [];
  const count = await withdrawSafetyCardTx(db, companyId, key, now, note, closed);
  await notifyClosedCards(db, closed);
  return count;
}

/**
 * Ends a fence-unavailable episode: withdraws its open card, forgets "keep agents stopped" and lets the key go, so a
 * later episode asks again. Returns how many open cards it withdrew.
 */
export async function closeFenceUnavailableCard(db: Db, companyId: string, now: Date, note: string): Promise<number> {
  await db.update(companies).set({ fenceKeptStoppedAt: null }).where(and(eq(companies.id, companyId), isNotNull(companies.fenceKeptStoppedAt)));
  return withdrawSafetyCard(db, companyId, fenceUnavailableKey(companyId), now, note);
}

/** Withdraws an open legacy fence-default card inside an existing transaction; keeps its key so it is never raised again. */
async function closeFenceCardTx(tx: Db, companyId: string, now: Date, closed: ClosedCard[]) {
  const note = "The owner chose the fence mode in Settings.";
  const withdrawn = { by: "system", note, at: now.toISOString() };
  const rows = await tx
    .update(decisions)
    .set({ status: "withdrawn", answeredAt: now, context: sql`${decisions.context} || ${JSON.stringify({ withdrawn })}::jsonb` })
    .where(and(eq(decisions.dedupeKey, fenceCardKey(companyId)), eq(decisions.status, "open")))
    .returning({ id: decisions.id });
  for (const r of rows) {
    await tx.update(notifications).set({ readAt: now }).where(and(eq(notifications.decisionId, r.id), isNull(notifications.readAt)));
    closed.push({ companyId, decisionId: r.id, note });
  }
}

/**
 * A choice made in Settings answers the question, so its open card goes. The key stays on the row, so the
 * card is never raised again.
 */
export async function closeFenceCard(db: Db, companyId: string, now: Date) {
  const closed: ClosedCard[] = [];
  await closeFenceCardTx(db, companyId, now, closed);
  await notifyClosedCards(db, closed);
}

export async function fenceDefaultSweep(db: Db, now: Date): Promise<{ raised: number; heldCards: number; released: number }> {
  const rows = await db
    .select({
      id: companies.id,
      name: companies.name,
      fenceMode: companies.fenceMode,
      fenceModeChosenAt: companies.fenceModeChosenAt,
      fenceOffWhileWorking: companies.fenceOffWhileWorking,
      fenceOffHostId: companies.fenceOffHostId,
      fenceOffFingerprint: companies.fenceOffFingerprint,
      fenceKeptStoppedAt: companies.fenceKeptStoppedAt,
      fenceAskReason: companies.fenceAskReason,
      sandbox: runners.sandbox,
      chatgpt: runners.chatgptSignin,
    })
    .from(companies)
    .leftJoin(runners, eq(runners.companyId, companies.id));

  const keyedRows = await db
    .select({ dedupeKey: decisions.dedupeKey, status: decisions.status })
    .from(decisions)
    .where(like(decisions.dedupeKey, "fence-unavailable:%"));
  const hasKey = new Set(keyedRows.map((r) => r.dedupeKey));
  const hasOpenKey = new Set(keyedRows.filter((r) => r.status === "open").map((r) => r.dedupeKey));

  let heldCards = 0;
  let released = 0;
  let raised = 0;

  for (const c of rows) {
    const level = c.sandbox?.level;
    const fenceWorking = isFenceWorkingLevel(level);
    const chosen = isFenceChosenOff(c, c.sandbox?.platform);
    const askReason = isAskReason(c.fenceAskReason);
    const key = fenceUnavailableKey(c.id);

    if (level === "unavailable" && !chosen && !c.fenceKeptStoppedAt) {
      const question = safetyCardQuestion("fence", { company: c.name, chatgpt: hasChatgptLogin(c.chatgpt), askReason });
      const inserted = await db
        .insert(decisions)
        .values({
          companyId: c.id,
          kind: "question",
          tier: "owner",
          question,
          options: [FENCE_KEEP_STOPPED, FENCE_RUN_UNFENCED],
          recommendedOption: FENCE_KEEP_STOPPED,
          recommendedWhy: "the safe choice. Chat with the CEO still works and agent work waits until the host can fence",
          dedupeKey: key,
          context: { type: "fence_unavailable" },
          createdAt: now,
        })
        .onConflictDoNothing()
        .returning({ id: decisions.id });
      heldCards += inserted.length;
      if (!inserted.length) await rewordOpenCard(db, key, question, safetyAskReasonLine("fence", askReason));
    } else if (fenceWorking || chosen) {
      if (c.fenceKeptStoppedAt != null || hasKey.has(key)) {
        released += await closeFenceUnavailableCard(db, c.id, now, "The runner can fence agents again, or the owner chose Off.");
      }
    } else if (c.fenceKeptStoppedAt && hasOpenKey.has(key)) {
      released += await withdrawSafetyCard(db, c.id, key, now, "The owner chose to keep agents stopped.");
    }

    if (c.fenceMode === "off" && c.fenceModeChosenAt == null && fenceWorking) {
      const inserted = await db
        .insert(decisions)
        .values({
          companyId: c.id,
          kind: "question",
          tier: "owner",
          question:
            `${c.name}'s agent fence is Off, but nobody chose that: Off was Boss Man's old default. ${FENCE_OFF_CONSEQUENCE}` +
            ` This company's runner can fence agents. Switch it to Watch: agents run inside the fence, every refusal is written to the permission log, and nothing new is asked of you. Or keep it Off.` +
            ` Nothing changes until you answer. You can change it later in Settings → Permissions → Agent fence.`,
          options: [FENCE_TO_WATCH, FENCE_KEEP_OFF],
          recommendedOption: FENCE_TO_WATCH,
          recommendedWhy: "the host can fence agents, so Watch adds the fence and records refusals; nothing new is asked of you",
          dedupeKey: fenceCardKey(c.id),
          context: { type: "fence_default" },
          createdAt: now,
        })
        .onConflictDoNothing()
        .returning({ id: decisions.id });
      raised += inserted.length;
    }
  }
  return { raised, heldCards, released };
}

/** Validates a Settings → Permissions fenceMode patch against the runner's latest sandbox report (BOS-5083). */
export function computeFenceModePatch(
  sandbox: SandboxReport | null,
  fenceMode: "off" | "watch" | "enforce",
  now: Date,
): {
  fenceMode: "off" | "watch" | "enforce";
  fenceModeChosenAt: Date;
  fenceOffWhileWorking: boolean;
  fenceOffHostId: string | null;
  fenceOffFingerprint: string | null;
  fenceKeptStoppedAt: null;
  fenceAskReason: null;
} {
  const working = isFenceWorkingLevel(sandbox?.level);
  if (fenceMode === "enforce" && !working) {
    throw new SafetyChoiceError(400, "fence_unavailable", "This company's runner can't fence agents, so enforce can't be switched on.");
  }
  if (fenceMode === "watch" && sandbox?.level === "unavailable") {
    throw new SafetyChoiceError(400, "fence_unavailable", "The agent fence isn't working on this machine, so Watch would do nothing. Choose what to do in Settings → Server and runner → Runner.");
  }
  if (fenceMode === "off") {
    if (working) {
      return {
        fenceMode: "off",
        fenceModeChosenAt: now,
        fenceOffWhileWorking: true,
        fenceOffHostId: null,
        fenceOffFingerprint: null,
        fenceKeptStoppedAt: null,
        fenceAskReason: null,
      };
    }
    if (!sandbox) {
      throw new SafetyChoiceError(409, "not_checked", SAFETY_NOT_CHECKED);
    }
    const hKey = hostKey(sandbox.platform);
    const fp = platformFingerprint(sandbox.platform);
    if (!hKey && !fp) {
      throw new SafetyChoiceError(409, "no_platform", SAFETY_NO_PLATFORM);
    }
    return {
      fenceMode: "off",
      fenceModeChosenAt: now,
      fenceOffWhileWorking: false,
      fenceOffHostId: hKey,
      fenceOffFingerprint: fp,
      fenceKeptStoppedAt: null,
      fenceAskReason: null,
    };
  }
  return {
    fenceMode,
    fenceModeChosenAt: now,
    fenceOffWhileWorking: false,
    fenceOffHostId: null,
    fenceOffFingerprint: null,
    fenceKeptStoppedAt: null,
    fenceAskReason: null,
  };
}

/**
 * Applies a PATCH /api/companies/:id update that includes fenceMode under the shared companies -> runners FOR NO KEY UPDATE lock
 * (BOS-5083), so it serialises cleanly against concurrent runner.sandbox reports.
 */
export async function updateCompanyWithFenceMode(
  db: Db,
  companyId: string,
  basePatch: Record<string, unknown>,
  fenceMode: "off" | "watch" | "enforce",
  now: Date,
) {
  const closed: ClosedCard[] = [];
  const updated = await db.transaction(async (tx) => {
    const locked = await lockCompanyAndRunner(tx, companyId);
    if (!locked) return null;
    const sandbox = (locked.runner?.sandbox as SandboxReport | null) ?? null;
    const fencePatch = computeFenceModePatch(sandbox, fenceMode, now);
    const [row] = await tx
      .update(companies)
      .set({ ...basePatch, ...fencePatch })
      .where(eq(companies.id, companyId))
      .returning();
    await closeFenceCardTx(tx, companyId, now, closed);
    if (fenceMode === "off") {
      await withdrawSafetyCardTx(tx, companyId, fenceUnavailableKey(companyId), now, "The owner chose Off in Settings.", closed);
    }
    return row ?? null;
  });
  await notifyClosedCards(db, closed);
  return updated;
}

/** The owner's answer on a fence-unavailable card: running without the fence is their choice of Off, pinned to this machine. */
export async function applyFenceUnavailableAnswer(db: Db, companyId: string, answer: string, now: Date) {
  if (answer === FENCE_KEEP_STOPPED) return chooseFence(db, companyId, false, now, "fence-unavailable card");
  if (answer === FENCE_RUN_UNFENCED) return chooseFence(db, companyId, true, now, "fence-unavailable card");
  return { alreadyWorking: false };
}

/** Refuses Watch on a runner that can no longer fence, before the card is closed (the same rule as Settings). */
export async function checkFenceAnswer(db: Db, companyId: string, answer: string): Promise<string | null> {
  if (answer !== FENCE_TO_WATCH) return null;
  const [r] = await db.select({ level: sql<string | null>`${runners.sandbox}->>'level'` }).from(runners).where(eq(runners.companyId, companyId));
  return isFenceWorkingLevel(r?.level) ? null : "The agent fence isn't working on this machine right now, so Watch would do nothing. Keep Off for now, or answer again once the fence works.";
}

/** Applies the owner's answer on the legacy fence-default card under lock. */
export async function applyFenceAnswer(db: Db, companyId: string, answer: string, now: Date) {
  await db.transaction(async (tx) => {
    const locked = await lockCompanyAndRunner(tx, companyId);
    if (!locked || locked.company.fenceModeChosenAt != null) return;
    const fenceMode = answer === FENCE_TO_WATCH ? "watch" : "off";
    const sandbox = (locked.runner?.sandbox as SandboxReport | null) ?? null;
    const working = isFenceWorkingLevel(sandbox?.level);
    let patch: Partial<typeof companies.$inferInsert>;
    if (fenceMode === "off") {
      if (working) {
        patch = { fenceMode: "off", fenceModeChosenAt: now, fenceOffWhileWorking: true, fenceOffHostId: null, fenceOffFingerprint: null, fenceKeptStoppedAt: null, fenceAskReason: null };
      } else if (sandbox) {
        const hKey = hostKey(sandbox.platform);
        const fp = platformFingerprint(sandbox.platform);
        if (!hKey && !fp) throw new SafetyChoiceError(409, "no_platform", SAFETY_NO_PLATFORM);
        patch = { fenceMode: "off", fenceModeChosenAt: now, fenceOffWhileWorking: false, fenceOffHostId: hKey, fenceOffFingerprint: fp, fenceKeptStoppedAt: null, fenceAskReason: null };
      } else {
        throw new SafetyChoiceError(409, "not_checked", SAFETY_NOT_CHECKED);
      }
    } else {
      patch = { fenceMode: "watch", fenceModeChosenAt: now, fenceOffWhileWorking: false, fenceOffHostId: null, fenceOffFingerprint: null, fenceKeptStoppedAt: null, fenceAskReason: null };
    }
    const [c] = await tx.update(companies).set(patch).where(and(eq(companies.id, companyId), isNull(companies.fenceModeChosenAt))).returning({ id: companies.id });
    if (c) {
      await record(tx, {
        companyId,
        kind: "settings",
        summary: fenceMode === "watch" ? "Owner switched the agent fence to Watch" : "Owner chose to keep the agent fence Off",
        detail: { fenceMode, from: "fence card" },
        at: now,
      });
    }
  });
}

// ---------- The network guard and the owner's choices (DR-049 point 1, BOS-938, BOS-5083) ----------

export const GUARD_RUN_WITHOUT = SAFETY_WORDS.guard.runLabel;
export const GUARD_KEEP_STOPPED = SAFETY_KEEP_STOPPED;
/** One card per episode of a runner whose network guard isn't proven on; the key is let go when the episode ends. */
export const guardUnavailableKey = (companyId: string) => `guard-unavailable:${companyId}`;

/** The company's runner's platform fingerprint now, or null (no runner, or one that reports none). */
export async function currentFingerprint(db: Db, companyId: string): Promise<string | null> {
  const [r] = await db.select({ sandbox: runners.sandbox }).from(runners).where(eq(runners.companyId, companyId));
  return platformFingerprint(r?.sandbox?.platform);
}

/** What Settings shows for each safety feature: whether it is proven, what the owner chose while it isn't, and any ask-again reason. */
export function featureStates(
  c: HoldCompany & { fenceKeptStoppedAt: Date | null; guardKeptStoppedAt: Date | null; fenceAskReason?: string | null; guardAskReason?: string | null },
  sandbox: SandboxReport | null,
) {
  const fingerprint = platformFingerprint(sandbox?.platform);
  const fenceProven = isFenceWorkingLevel(sandbox?.level);
  const fenceOff = isFenceChosenOff(c, sandbox?.platform);
  const guardProven = sandbox?.guard?.state === "on";
  const guardOff = isGuardChosenOff(c, sandbox?.platform);
  const fenceAsk = !fenceProven ? isAskReason(c.fenceAskReason) : null;
  const guardAsk = !guardProven ? isAskReason(c.guardAskReason) : null;
  return {
    fingerprint,
    fence: {
      proven: fenceProven,
      runWithout: !fenceProven && fenceOff,
      keptStopped: !fenceProven && !!c.fenceKeptStoppedAt,
      ...(fenceAsk ? { askReason: fenceAsk } : {}),
    },
    guard: {
      proven: guardProven,
      runWithout: !guardProven && guardOff,
      keptStopped: !guardProven && !!c.guardKeptStoppedAt,
      reason: sandbox?.guard?.reason ?? null,
      ...(guardAsk ? { askReason: guardAsk } : {}),
    },
  };
}

/**
 * The owner's choice about running without the network guard under lock (BOS-5083):
 * - If the latest report already shows the guard working, never save "run without": clear any stale pin and close open cards.
 * - If runWithout is true and the runner has no platform, refuse with SafetyChoiceError.
 */
export async function chooseGuard(db: Db, companyId: string, runWithout: boolean, now: Date): Promise<{ alreadyWorking: boolean }> {
  const closed: ClosedCard[] = [];
  const res = await db.transaction(async (tx) => {
    const locked = await lockCompanyAndRunner(tx, companyId);
    if (!locked) return { alreadyWorking: false };
    const sandbox = (locked.runner?.sandbox as SandboxReport | null) ?? null;
    if (sandbox?.guard?.state === "on") {
      await tx
        .update(companies)
        .set({ guardOffChosenAt: null, guardOffHostId: null, guardOffFingerprint: null, guardKeptStoppedAt: null, guardAskReason: null })
        .where(eq(companies.id, companyId));
      await withdrawSafetyCardTx(tx, companyId, guardUnavailableKey(companyId), now, "The network guard already works on this machine.", closed);
      return { alreadyWorking: true };
    }
    if (runWithout) {
      if (!sandbox) throw new SafetyChoiceError(409, "not_checked", SAFETY_NOT_CHECKED);
      const hKey = hostKey(sandbox.platform);
      const fp = platformFingerprint(sandbox.platform);
      if (!hKey && !fp) throw new SafetyChoiceError(409, "no_platform", SAFETY_NO_PLATFORM);
      await withdrawSafetyCardTx(tx, companyId, guardUnavailableKey(companyId), now, "The owner chose to run agents without the network guard.", closed);
      await tx
        .update(companies)
        .set({ guardOffChosenAt: now, guardOffHostId: hKey, guardOffFingerprint: fp, guardKeptStoppedAt: null, guardAskReason: null })
        .where(eq(companies.id, companyId));
      await record(tx, {
        companyId,
        kind: "settings",
        summary: "Owner chose to run agents without the network guard on this runner",
        detail: { feature: "guard", runWithout: true },
        at: now,
      });
      return { alreadyWorking: false };
    }
    await withdrawSafetyCardTx(tx, companyId, guardUnavailableKey(companyId), now, "The owner chose to keep agents stopped.", closed);
    await tx
      .update(companies)
      .set({ guardOffChosenAt: null, guardOffHostId: null, guardOffFingerprint: null, guardKeptStoppedAt: now, guardAskReason: null })
      .where(eq(companies.id, companyId));
    await record(tx, {
      companyId,
      kind: "settings",
      summary: "Owner chose to keep agents stopped until the network guard is proven",
      detail: { feature: "guard", runWithout: false },
      at: now,
    });
    return { alreadyWorking: false };
  });
  await notifyClosedCards(db, closed);
  return res;
}

/**
 * The owner's two choices for the fence on a host where the fence isn't working, under lock (BOS-5083):
 * - If the latest report already shows the fence working, never save "run without": clear stale pins and close open cards.
 * - If runWithout is true and the runner has no platform, refuse with SafetyChoiceError.
 */
export async function chooseFence(db: Db, companyId: string, runWithout: boolean, now: Date, from = "settings"): Promise<{ alreadyWorking: boolean }> {
  const closed: ClosedCard[] = [];
  const res = await db.transaction(async (tx) => {
    const locked = await lockCompanyAndRunner(tx, companyId);
    if (!locked) return { alreadyWorking: false };
    const sandbox = (locked.runner?.sandbox as SandboxReport | null) ?? null;
    if (isFenceWorkingLevel(sandbox?.level)) {
      const clearPinnedOff = locked.company.fenceMode === "off" && !locked.company.fenceOffWhileWorking;
      await tx
        .update(companies)
        .set({
          ...(clearPinnedOff ? { fenceMode: "watch", fenceModeChosenAt: now } : {}),
          fenceOffHostId: null,
          fenceOffFingerprint: null,
          fenceKeptStoppedAt: null,
          fenceAskReason: null,
        })
        .where(eq(companies.id, companyId));
      await withdrawSafetyCardTx(tx, companyId, fenceUnavailableKey(companyId), now, "The agent fence already works on this machine.", closed);
      return { alreadyWorking: true };
    }
    if (runWithout) {
      if (!sandbox) throw new SafetyChoiceError(409, "not_checked", SAFETY_NOT_CHECKED);
      const hKey = hostKey(sandbox.platform);
      const fp = platformFingerprint(sandbox.platform);
      if (!hKey && !fp) throw new SafetyChoiceError(409, "no_platform", SAFETY_NO_PLATFORM);
      await tx
        .update(companies)
        .set({
          fenceMode: "off",
          fenceModeChosenAt: now,
          fenceOffWhileWorking: false,
          fenceOffHostId: hKey,
          fenceOffFingerprint: fp,
          fenceKeptStoppedAt: null,
          fenceAskReason: null,
        })
        .where(eq(companies.id, companyId));
      await record(tx, {
        companyId,
        kind: "settings",
        summary: "Owner chose to run agents without the fence: this company's runner can't fence agents",
        detail: { fenceMode: "off", from },
        at: now,
      });
      await withdrawSafetyCardTx(tx, companyId, fenceUnavailableKey(companyId), now, "The owner chose to run agents without the fence.", closed);
      await closeFenceCardTx(tx, companyId, now, closed);
      return { alreadyWorking: false };
    }
    await withdrawSafetyCardTx(tx, companyId, fenceUnavailableKey(companyId), now, "The owner chose to keep agents stopped.", closed);
    await tx
      .update(companies)
      .set({
        fenceMode: "watch",
        fenceModeChosenAt: now,
        fenceOffWhileWorking: false,
        fenceOffHostId: null,
        fenceOffFingerprint: null,
        fenceKeptStoppedAt: now,
        fenceAskReason: null,
      })
      .where(eq(companies.id, companyId));
    await record(tx, {
      companyId,
      kind: "settings",
      summary: "Owner chose to keep agents stopped until the fence works",
      detail: { fenceMode: "watch" },
      at: now,
    });
    await closeFenceCardTx(tx, companyId, now, closed);
    return { alreadyWorking: false };
  });
  await notifyClosedCards(db, closed);
  return res;
}

export async function applyGuardAnswer(db: Db, companyId: string, answer: string, now: Date) {
  if (answer === GUARD_RUN_WITHOUT) return chooseGuard(db, companyId, true, now);
  if (answer === GUARD_KEEP_STOPPED) return chooseGuard(db, companyId, false, now);
  return { alreadyWorking: false };
}

/** Ends a guard episode: withdraws its open card and lets the key go. Returns how many open cards it withdrew. */
export async function closeGuardCard(db: Db, companyId: string, now: Date, note: string): Promise<number> {
  await db.update(companies).set({ guardKeptStoppedAt: null }).where(and(eq(companies.id, companyId), isNotNull(companies.guardKeptStoppedAt)));
  return withdrawSafetyCard(db, companyId, guardUnavailableKey(companyId), now, note);
}

/**
 * One owner card per episode of a runner that reported its network guard isn't on, in a company whose owner hasn't
 * chosen to run without it on this machine; the card goes by itself once the guard is proven or the choice is made.
 */
export async function guardHoldSweep(db: Db, now: Date): Promise<{ raised: number; released: number }> {
  const rows = await db
    .select({
      id: companies.id,
      name: companies.name,
      guardOffChosenAt: companies.guardOffChosenAt,
      guardOffHostId: companies.guardOffHostId,
      guardOffFingerprint: companies.guardOffFingerprint,
      guardKeptStoppedAt: companies.guardKeptStoppedAt,
      guardAskReason: companies.guardAskReason,
      sandbox: runners.sandbox,
    })
    .from(companies)
    .innerJoin(runners, eq(runners.companyId, companies.id));
  let raised = 0;
  let released = 0;
  for (const c of rows) {
    const state = c.sandbox?.guard?.state;
    const chosen = isGuardChosenOff(c, c.sandbox?.platform);
    const askReason = isAskReason(c.guardAskReason);
    const key = guardUnavailableKey(c.id);
    if (state === "absent" && !chosen && !c.guardKeptStoppedAt) {
      const question = safetyCardQuestion("guard", { company: c.name, reason: c.sandbox?.guard?.reason, askReason });
      const r = await db
        .insert(decisions)
        .values({
          companyId: c.id,
          kind: "question",
          tier: "owner",
          question,
          options: [GUARD_KEEP_STOPPED, GUARD_RUN_WITHOUT],
          recommendedOption: GUARD_KEEP_STOPPED,
          recommendedWhy: "the safe choice. Chat with the CEO still works and agent work waits until the guard is fixed",
          dedupeKey: key,
          context: { type: "guard_unavailable" },
          createdAt: now,
        })
        .onConflictDoNothing()
        .returning({ id: decisions.id });
      raised += r.length;
      if (!r.length) await rewordOpenCard(db, key, question, safetyAskReasonLine("guard", askReason));
    } else if (state === "on" || chosen) {
      released += await closeGuardCard(db, c.id, now, "The network guard is proven on, or the owner chose to run without it.");
    } else if (c.guardKeptStoppedAt) {
      released += await withdrawSafetyCard(db, c.id, key, now, "The owner chose to keep agents stopped.");
    }
  }
  return { raised, released };
}

/**
 * Records a runner's latest sandbox self-test and reconciles both agent fence and network guard choices atomically
 * under a single companies -> runners FOR NO KEY UPDATE lock (BOS-5083). Always resolves companyId from the authenticated
 * runner row, never from the report payload, and dispatches owner notices strictly after the transaction commits.
 */
export async function reconcileSandboxSafety(
  db: Db,
  runnerId: string,
  report: SandboxReport,
  at: Date,
  deps: { notify?: SafetyNotify } = {},
): Promise<void> {
  const [ref] = await db.select({ companyId: runners.companyId }).from(runners).where(eq(runners.id, runnerId));
  if (!ref) return;

  const closedCards: ClosedCard[] = [];
  const recoveredFeatures: SafetyFeature[] = [];
  const keptFeatures: SafetyFeature[] = [];
  let recoveredStatus: SafetyRecoveredStatus = "running";
  let companyName = "";

  const committed = await db.transaction(async (tx) => {
    const locked = await lockCompanyAndRunner(tx, ref.companyId);
    if (!locked || !locked.runner || locked.runner.id !== runnerId) return false;

    const co = locked.company;
    companyName = co.name;
    const prevSandbox = (locked.runner.sandbox as SandboxReport | null) ?? null;

    await tx.update(runners).set({ sandbox: report, sandboxCheckedAt: at }).where(eq(runners.id, runnerId));

    const prevHostKey = hostKey(prevSandbox?.platform);
    const nextHostKey = hostKey(report.platform);
    const nextFp = platformFingerprint(report.platform);

    const patch: Partial<typeof companies.$inferInsert> = {};
    const activities: Array<{ summary: string; detail: Record<string, unknown> }> = [];

    // ---- 1. Agent fence reconciliation ----
    const prevFenceWorking = isFenceWorkingLevel(prevSandbox?.level);
    const prevFenceUnavailable = prevSandbox?.level === "unavailable";
    const nextFenceWorking = isFenceWorkingLevel(report.level);
    const nextFenceUnavailable = report.level === "unavailable";
    const deliberateFenceOff = co.fenceMode === "off" && co.fenceModeChosenAt != null && co.fenceOffWhileWorking;

    if (!deliberateFenceOff) {
      if (nextFenceWorking) {
        const hadPinnedOff = co.fenceMode === "off" && co.fenceModeChosenAt != null;
        const hadAnyState = hadPinnedOff || co.fenceOffHostId != null || co.fenceOffFingerprint != null || co.fenceKeptStoppedAt != null || co.fenceAskReason != null;
        const closedCount = await withdrawSafetyCardTx(tx, co.id, fenceUnavailableKey(co.id), at, "The agent fence works on this machine again.", closedCards);
        if (hadAnyState) {
          if (hadPinnedOff) {
            patch.fenceMode = "watch";
            patch.fenceModeChosenAt = at;
          }
          patch.fenceOffWhileWorking = false;
          patch.fenceOffHostId = null;
          patch.fenceOffFingerprint = null;
          patch.fenceKeptStoppedAt = null;
          patch.fenceAskReason = null;
        }
        const afterFenceMode = patch.fenceMode ?? co.fenceMode;
        if (afterFenceMode !== "off" && !prevFenceWorking && (prevFenceUnavailable || hadPinnedOff || co.fenceKeptStoppedAt != null || closedCount > 0)) {
          recoveredFeatures.push("fence");
          activities.push({ summary: "Agent fence now works on this machine; Boss Man switched back to using it", detail: { feature: "fence", event: "recovered", level: report.level } });
        }
      } else if (nextFenceUnavailable) {
        if (prevFenceWorking) {
          // Regression (Working -> Unavailable): clear any pinned override in the same write and hold.
          if (co.fenceMode === "off" && co.fenceModeChosenAt != null) {
            patch.fenceMode = "watch";
            patch.fenceModeChosenAt = at;
          }
          patch.fenceOffWhileWorking = false;
          patch.fenceOffHostId = null;
          patch.fenceOffFingerprint = null;
          patch.fenceKeptStoppedAt = null;
          patch.fenceAskReason = "stopped_working";
          activities.push({ summary: "Agent fence stopped working on this machine; holding new tasks until the owner chooses", detail: { feature: "fence", event: "stopped_working" } });
        } else if (co.fenceMode === "off" && co.fenceModeChosenAt != null && !co.fenceOffHostId && !co.fenceOffFingerprint) {
          // Legacy unpinned fence Off on an unavailable runner: pin on first report with a platform.
          if (nextHostKey || nextFp) {
            patch.fenceOffHostId = nextHostKey;
            patch.fenceOffFingerprint = nextFp;
            patch.fenceKeptStoppedAt = null;
            patch.fenceAskReason = null;
          }
        } else if (co.fenceMode === "off" && co.fenceModeChosenAt != null) {
          if (sameMachine(co.fenceOffHostId, co.fenceOffFingerprint, report.platform)) {
            if (!co.fenceOffHostId && nextHostKey) patch.fenceOffHostId = nextHostKey;
            if (co.fenceAskReason != null) patch.fenceAskReason = null;
            if (co.fenceKeptStoppedAt != null) patch.fenceKeptStoppedAt = null;
            if (nextFp != null && co.fenceOffFingerprint !== nextFp) {
              patch.fenceOffFingerprint = nextFp;
              if (co.fenceOffFingerprint != null) {
                keptFeatures.push("fence");
                activities.push({ summary: "System or Docker updated on the same machine; kept owner's choice to run without the agent fence", detail: { feature: "fence", event: "kept_across_update" } });
              }
            }
          } else {
            // Different machine, or platform changed with no hostId: keep saved choice unchanged so sameMachine stays false and holds.
            if (co.fenceKeptStoppedAt != null) patch.fenceKeptStoppedAt = null;
            const reason: SafetyAskReason = co.fenceOffHostId && nextHostKey && co.fenceOffHostId !== nextHostKey ? "different_machine" : !co.fenceOffHostId || !nextHostKey ? "platform_changed_no_host_id" : "different_machine";
            if (co.fenceAskReason !== reason) patch.fenceAskReason = reason;
          }
        } else if (co.fenceKeptStoppedAt != null) {
          if (prevHostKey && nextHostKey && prevHostKey !== nextHostKey) {
            patch.fenceKeptStoppedAt = null;
            patch.fenceAskReason = "different_machine";
          }
        }
      }
    }

    // ---- 2. Network guard reconciliation ----
    const prevGuardWorking = prevSandbox?.guard?.state === "on";
    const prevGuardAbsent = prevSandbox != null && prevSandbox.guard?.state !== "on";
    const nextGuardWorking = report.guard?.state === "on";

    if (nextGuardWorking) {
      const hadPinnedOff = co.guardOffChosenAt != null;
      const hadAnyState = hadPinnedOff || co.guardOffHostId != null || co.guardOffFingerprint != null || co.guardKeptStoppedAt != null || co.guardAskReason != null;
      const closedCount = await withdrawSafetyCardTx(tx, co.id, guardUnavailableKey(co.id), at, "The network guard works on this machine again.", closedCards);
      if (hadAnyState) {
        patch.guardOffChosenAt = null;
        patch.guardOffHostId = null;
        patch.guardOffFingerprint = null;
        patch.guardKeptStoppedAt = null;
        patch.guardAskReason = null;
      }
      if (!prevGuardWorking && (prevGuardAbsent || hadPinnedOff || co.guardKeptStoppedAt != null || closedCount > 0)) {
        recoveredFeatures.push("guard");
        activities.push({ summary: "Network guard now works on this machine; Boss Man is using it for new tasks", detail: { feature: "guard", event: "recovered" } });
      }
    } else {
      if (prevGuardWorking) {
        // Regression (Working -> Unavailable): clear any pinned override in the same write and hold.
        patch.guardOffChosenAt = null;
        patch.guardOffHostId = null;
        patch.guardOffFingerprint = null;
        patch.guardKeptStoppedAt = null;
        patch.guardAskReason = "stopped_working";
        activities.push({ summary: "Network guard stopped working on this machine; holding new tasks until the owner chooses", detail: { feature: "guard", event: "stopped_working" } });
      } else if (co.guardOffChosenAt != null) {
        if (sameMachine(co.guardOffHostId, co.guardOffFingerprint, report.platform)) {
          if (!co.guardOffHostId && nextHostKey) patch.guardOffHostId = nextHostKey;
          if (co.guardAskReason != null) patch.guardAskReason = null;
          if (co.guardKeptStoppedAt != null) patch.guardKeptStoppedAt = null;
          if (nextFp != null && co.guardOffFingerprint !== nextFp) {
            patch.guardOffFingerprint = nextFp;
            if (co.guardOffFingerprint != null) {
              keptFeatures.push("guard");
              activities.push({ summary: "System or Docker updated on the same machine; kept owner's choice to run without the network guard", detail: { feature: "guard", event: "kept_across_update" } });
            }
          }
        } else {
          if (co.guardKeptStoppedAt != null) patch.guardKeptStoppedAt = null;
          const reason: SafetyAskReason = co.guardOffHostId && nextHostKey && co.guardOffHostId !== nextHostKey ? "different_machine" : !co.guardOffHostId || !nextHostKey ? "platform_changed_no_host_id" : "different_machine";
          if (co.guardAskReason !== reason) patch.guardAskReason = reason;
        }
      } else if (co.guardKeptStoppedAt != null) {
        if (prevHostKey && nextHostKey && prevHostKey !== nextHostKey) {
          patch.guardKeptStoppedAt = null;
          patch.guardAskReason = "different_machine";
        }
      }
    }

    if (Object.keys(patch).length > 0) {
      await tx.update(companies).set(patch).where(eq(companies.id, co.id));
    }
    if (recoveredFeatures.length > 0) {
      const prevPlat = prevSandbox?.platform ?? report.platform;
      const fenceStoppedBefore = !prevFenceWorking && !isFenceChosenOff(co, prevPlat);
      const guardStoppedBefore = !prevGuardWorking && !isGuardChosenOff(co, prevPlat);
      const afterCo = { ...co, ...patch };
      const fenceStoppedAfter = !nextFenceWorking && !isFenceChosenOff(afterCo, report.platform);
      const guardStoppedAfter = !nextGuardWorking && !isGuardChosenOff(afterCo, report.platform);
      recoveredStatus = fenceStoppedAfter ? { stoppedBy: "fence" } : guardStoppedAfter ? { stoppedBy: "guard" } : fenceStoppedBefore || guardStoppedBefore ? "started" : "running";
    }
    for (const a of activities) {
      await record(tx, { companyId: co.id, kind: "settings", summary: a.summary, detail: a.detail, at });
    }
    return true;
  });

  if (!committed) return;

  await notifyClosedCards(db, closedCards);
  if (recoveredFeatures.length > 0 && deps.notify) {
    const msg = safetyRecoveredNotice(companyName, recoveredFeatures, recoveredStatus);
    await deps.notify({ companyId: ref.companyId, agentId: null, level: "flag", title: msg.title, body: msg.body, link: `#/settings/${ref.companyId}/runner` });
  }
  if (keptFeatures.length > 0 && deps.notify) {
    const msg = safetyUpdateKeptNotice(companyName, keptFeatures);
    await deps.notify({ companyId: ref.companyId, agentId: null, level: "flag", title: msg.title, body: msg.body, link: `#/settings/${ref.companyId}/runner` });
  }
}
