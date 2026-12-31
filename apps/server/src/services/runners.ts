// Runner registration, authentication and event ingestion (R31).
import { randomBytes } from "node:crypto";
import { and, eq, gt, inArray, isNotNull, isNull, like, lt, max, sql } from "drizzle-orm";
import { z } from "zod";
import { AddonReport, capRunFence, DOLLAR_KINDS, isInfiniteModel, OPENCODE_STORE_USAGE_FEATURE, recordsPlanCost, REPO_URL_COMMAND_TYPES, standardCostMicros, type JournalEntry, type RUNNER_FEATURES, type RunnerCommand, type RunnerEvent, type SandboxReport } from "@boss-man/shared";
import { hashToken } from "../auth.js";
import type { Db } from "../db/client.js";
import { record } from "./activity.js";
import { checkEndedRun, checkUnpricedRun, isUnpricedCheck, reconcileRunCost, type UnpricedFinding } from "./cost-check.js";
import { fetchedPriceFor } from "./model-price-read.js";
import { recordChatgpt } from "./chatgpt-signin.js";
import { closeConnection, openConnection } from "./runner-connections.js";
import { recordRunChangeAfterEnd } from "./run-changes.js";
import { recordRestart, type HelloRestart, type LastRestart } from "./runner-restarts.js";
import { opencodeMajor, recordOpencodeMajor, recordOpencodeStore } from "./opencode-version.js";
import { redact } from "./error-buffer.js";
import { agents, costEvents, decisions, engagements, fundingSources, notifications, projects, runnerEventAttempts, runnerEvents, runners, runs, runTokens, settings, tickets } from "../db/schema.js";
import { reconcileSandboxSafety, type SafetyNotify } from "./fence-default.js";
import type { fundingService } from "./funding.js";
import { endUsedUpOnCleanRun, giveBackProbe, recordUsedUp } from "./account-used-up.js";
import { lastRealReset, limitWindowKey } from "./limit-requeue.js";

/** How many times one event may fail with an unexplained (uncoded) error before it is stored, marked and acked (BOS-606). */
const MAX_APPLY_ATTEMPTS = 3;

/** A run started this recently may not be on the runner's list yet; and the wait before the list is acted on lets the runner replay what it finished while offline (BOS-583). */
export const LIVE_RUNS_GRACE_MS = 60_000;

type Runner = typeof runners.$inferSelect;
/** The transaction handle drizzle passes to `db.transaction`, so apply steps share the ingest transaction. */
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
/**
 * The runner a request went to has gone away (it disconnected or restarted), so no reply will ever come (DR-014).
 * Callers that run long work on a runner treat this as the host being cut off, not the work failing.
 */
export class RunnerGone extends Error {
  constructor(message = "The runner restarted while this was running.") {
    super(message);
    this.name = "RunnerGone";
  }
}

/** BOS-4495: the runner did not answer within the wait (a silent runner, not an error reply about one request). */
export class RunnerTimeout extends Error {
  constructor(message = "The runner didn't answer in time.") {
    super(message);
    this.name = "RunnerTimeout";
  }
}

export type CommandSender = (command: RunnerCommand) => boolean;

export type PermissionHook = (runner: Runner, event: Extract<RunnerEvent, { type: "run.permission_request" }>) => Promise<unknown>;

/**
 * What a stored Google agy reading means for the cards. `lapsed`: the runner went from signed in to signed out unasked (BOS-3379).
 * `stopped`: the runner isn't starting agy, and why; `wasStopped`: the reading before this one said so too (BOS-4616).
 */
export type GoogleReading = { signedIn: boolean | "unknown"; lapsed?: boolean; stopped?: { reason: string; sure: boolean }; wasStopped?: boolean; ownerSignedOut?: boolean };

/** How long after a runner connects its queued runs are still starting up. */
export const RUNNER_SETTLE_MS = 10 * 60_000;

/**
 * Timeout for runner workspace requests that may wait on the repo lock, reopen a worktree or fetch origin (BOS-4333).
 * Matches the runner's 60 s fetch timeout; fast local-only reads (workspace.head, workspace.file, workspace.image) keep the 15 s default.
 */
export const RUNNER_WORKSPACE_REQUEST_TIMEOUT_MS = 60_000;

export function runnersService(db: Db, funding: ReturnType<typeof fundingService>, deps: { notify?: SafetyNotify } = {}) {
  let onPermission: PermissionHook | null = null;
  // BOS-3726: reads a ticket's branch head when a stepped-down run ends, so a commit is noticed at once (run-changes.ts).
  let branchHead: ((ticketId: string) => Promise<string | null>) | null = null;
  let onCostAlert: ((alert: { companyId: string; question: string }) => Promise<unknown>) | null = null;
  let onUnpricedAlert: ((finding: UnpricedFinding) => Promise<unknown>) | null = null;
  // BOS-3485: reads the provider's price for a model with none, before the run's start or end is applied (never inside the transaction).
  let beforeRunEvent: ((ev: { type: "run.started" | "run.ended"; runId: string; model?: string | null }) => Promise<unknown>) | null = null;
  let onGoogleSignin: ((companyId: string, reading: GoogleReading) => Promise<unknown>) | null = null;
  let onChatgptSignin: ((companyId: string, lapsed: boolean) => Promise<unknown>) | null = null;
  const listeners: Array<(runner: Runner, event: RunnerEvent) => void> = [];
  // Runs before listeners and is awaited, for cheap bookkeeping a reader must see straight after the event (BOS-217).
  const syncHooks: Array<(runner: Runner, event: RunnerEvent) => Promise<unknown>> = [];
  const connectListeners: Array<(runnerId: string) => unknown> = [];
  const restartListeners: Array<(runner: Runner, last: LastRestart) => unknown> = [];
  const lostListeners: Array<(runId: string) => unknown> = [];
  let liveRunsDelayMs = LIVE_RUNS_GRACE_MS;
  // shortcut: tags the after-commit list of a run.ended for a run already ended (BOS-4404), so ingest skips the end hooks; lives for one ingest call, nothing to lose on restart.
  const quietEnds = new WeakSet<object>();
  const endedAlready = (): Array<() => Promise<unknown>> => {
    const none: Array<() => Promise<unknown>> = [];
    quietEnds.add(none);
    return none;
  };
  const resumeListeners: Array<(runner: Runner, pending: Array<{ runId: string; requestId: string }>) => unknown> = [];
  // shortcut: pending requests and live sockets belong to this process; lost on restart, harmless because runners reconnect and callers time out.
  /** Requests waiting for a runner's reply, by request id. */
  const pending = new Map<string, { resolve: (data: unknown) => void; reject: (err: Error) => void; timer: NodeJS.Timeout; runnerId: string }>();
  /** Fails every request still waiting on this runner at once, so nothing waits for a reply that can't come (DR-014). */
  const failPending = (runnerId: string, reason: string) => {
    for (const [id, p] of [...pending]) {
      if (p.runnerId !== runnerId) continue;
      clearTimeout(p.timer);
      pending.delete(id);
      p.reject(new RunnerGone(reason));
    }
  };
  // shortcut: live sockets belong to this process; lost on restart, harmless because runners reconnect.
  /** Live connections, so commands can reach a runner. */
  const connected = new Map<string, CommandSender>();
  // shortcut: per live socket; lost on restart, harmless because a runner sends its features again in hello.
  const features = new Map<string, string[]>();
  // shortcut: when each runner last connected; lost on a server restart, which only makes "settling" read false.
  const connectedAt = new Map<string, number>();
  // shortcut: when this server first saw each runner's current process after a restart (BOS-579). Lost on a server
  // restart: a hello after that compares the boot id with the stored one, so only a server restart in the few
  // minutes between a runner's restart and the lost-run sweep misses its stale runs.
  const restartedAt = new Map<string, number>();

  /** Marks a run ended and logs it. Runs inside the caller's transaction so a failed apply rolls the stored event back. */
  async function markEnded(
    tx: Tx,
    runId: string,
    at: Date,
    outcome: string | null,
    usage?: { inputTokens: number; outputTokens: number; cachedReadTokens: number; cachedWriteTokens: number },
    storeCounted?: boolean,
    memory?: { agentPeakBytes: number; childrenPeakBytes: number },
  ) {
    // A run Boss Man stopped on purpose (the run time limit, BOS-846) says why. A real finish keeps the outcome
    // the runner reported (BOS-866): a run that finished in the gap before the runner confirmed the stop was not
    // cut off, so only a runner that really stopped it (outcome "cancelled", or none) takes the stored reason over.
    if (outcome === null || outcome === "cancelled") {
      const [r] = await tx.select({ stopReason: runs.stopReason }).from(runs).where(eq(runs.id, runId));
      if (r?.stopReason) outcome = `stopped: ${r.stopReason}`;
    }
    const tokens = usage ? { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, cachedReadTokens: usage.cachedReadTokens, cachedWriteTokens: usage.cachedWriteTokens } : {};
    // BOS-4618: per-run OpenCode store-counted mark (true/false); absent on an older runner, leaving the column null.
    const storeMark = storeCounted !== undefined ? { opencodeStoreCounted: storeCounted } : {};
    const mem = memory ? { peakAgentMemoryBytes: memory.agentPeakBytes, peakChildrenMemoryBytes: memory.childrenPeakBytes } : {};
    // BOS-4404: a run is ended once. The never-started sweep ends a run "lost: never started" and then asks the runner
    // to drop it; the runner's "cancelled" answer arrived later and rewrote the outcome, and fired the end hooks (chat's
    // "asked again" wake among them) a second time. A later end now only adds the tokens and memory it carries.
    const [ended] = await tx
      .update(runs)
      .set({ endedAt: at, outcome, ...tokens, ...storeMark, ...mem })
      .where(and(eq(runs.id, runId), isNull(runs.endedAt)))
      .returning({ fundingSourceId: runs.fundingSourceId, companyId: runs.companyId, agentId: runs.agentId, ticketId: runs.ticketId, purpose: runs.purpose, outcome: runs.outcome, startedAt: runs.startedAt });
    if (!ended) {
      if (usage || memory || storeCounted !== undefined) await tx.update(runs).set({ ...tokens, ...storeMark, ...mem }).where(eq(runs.id, runId));
      return undefined;
    }
    // BOS-3701: a refusal for a usage limit marks the account used up until the reset the provider gave (else the next
    // probe, 30 minutes on and then doubling up to 12 hours), so the scheduler holds its agents' wakes instead of starting
    // runs that fail at once; a clean run on it ends the hold. Any funding source kind. BOS-4630: a probe that ended with
    // neither (cut off, or some other error) said nothing about the account, so it gives back the longer wait it claimed.
    const hdb = tx as unknown as Db;
    const failed = !!outcome?.startsWith("error:");
    const cutOff = /^(lost|interrupted|cancelled|stopped)/i.test(outcome ?? "");
    if (ended.fundingSourceId) {
      const sourceId = ended.fundingSourceId;
      if (!failed && !cutOff) await endUsedUpOnCleanRun(hdb, { fundingSourceId: sourceId, startedAt: ended.startedAt }, at);
      else if (!failed || !(await recordUsedUp(hdb, { fundingSourceId: sourceId, text: outcome!, at, runStartedAt: ended.startedAt }, (window) => lastRealReset(hdb, sourceId, limitWindowKey(window.replace(/^the /, "")), at)))) await giveBackProbe(hdb, { fundingSourceId: sourceId }, ended.startedAt, at);
    } else if (ended.agentId) {
      // BOS-3730: a run with no account used its company's default login; a Claude one records or ends that login's hold.
      const [agent] = await tx.select({ agentKind: agents.agentKind }).from(agents).where(eq(agents.id, ended.agentId));
      if (agent && agent.agentKind === "claude") {
        if (!failed && !cutOff) await endUsedUpOnCleanRun(hdb, { fundingSourceId: null, companyId: ended.companyId, startedAt: ended.startedAt }, at);
        else if (!failed || !(await recordUsedUp(hdb, { companyId: ended.companyId, text: outcome!, at, runStartedAt: ended.startedAt }))) await giveBackProbe(hdb, { companyId: ended.companyId }, ended.startedAt, at);
      }
    }
    // A run refused with "weekly limit" proves its account is full whatever the last reading said: mark it
    // full for an hour so new runs go to the next account instead of failing there again (BOS-463). A
    // real reading from the account replaces this as soon as one arrives.
    if (ended?.fundingSourceId && outcome && /weekly limit/i.test(outcome)) {
      await funding.recordQuota(ended.fundingSourceId, [{ provider: "anthropic", window: "seven_day", utilization: 1, resetsAt: new Date(at.getTime() + 60 * 60_000), status: "rejected", overageInUse: false }], at, tx, ended.startedAt);
    }
    // The run is over, so its token goes with it (BOS-513).
    // On `tx`, never the outer `db`: PGlite has one connection, so an outer-handle statement inside the
    // ingest transaction waits for it forever (BOS-623).
    await tx.delete(runTokens).where(eq(runTokens.runId, runId));
    // A finished run's own questions are moot: its permission requests leave the queue, and its
    // stall alert is closed by the one closer on `runActive`, which says why it went (DR-016, BOS-470).
    await tx
      .update(decisions)
      .set({
        status: "withdrawn",
        dedupeKey: null,
        context: sql`jsonb_set(${decisions.context}, '{withdrawn}', ${JSON.stringify({ by: "system", note: "The agent finished before this was answered, so there is nothing left to approve. No action needed.", at: at.toISOString() })}::jsonb, true)`,
      })
      .where(and(eq(decisions.status, "open"), eq(decisions.kind, "permission"), sql`${decisions.context}->>'runId' = ${runId}`));
    // Those cards are settled, so their notifications are read now rather than on the next feed poll (BOS-413).
    await tx
      .update(notifications)
      .set({ readAt: at })
      .where(and(isNull(notifications.readAt), sql`${notifications.decisionId} in (select ${decisions.id} from ${decisions} where coalesce(${decisions.context}->>'runId', '') = ${runId} and ${decisions.status} <> 'open')`));
    if (ended.purpose !== "chat") await record(tx, { companyId: ended.companyId, agentId: ended.agentId, ticketId: ended.ticketId, kind: "run_ended", summary: `Run ended: ${ended.outcome ?? "ended"}`, at });
    return ended;
  }

  /**
   * Adds one cost row to an ended run so its total matches list price when the agent tool's own counter priced the
   * model at out-of-date rates (BOS-3312), and fills one in when the tool recorded none at all (BOS-3377: OpenCode on
   * Ollama Cloud leaves no run.cost row, so the server costs the run from its tokens). Runs after `markEnded`, so the
   * run's token counts are already stored. The per-turn `run.cost` rows are left as recorded. Same skips as the per-turn
   * path: an infinite-model run spends no plan credits, and a model with no list price is never guessed.
   */
  async function reconcileEndedRunCost(tx: Tx, runId: string, companyId: string, at: Date) {
    const [run] = await tx.select().from(runs).where(eq(runs.id, runId));
    if (!run || !run.fundingSourceId) return;
    if (isInfiniteModel(run.model)) return;
    // The model is priced by its funding provider: an Ollama Cloud run by ollama.com/pricing (BOS-3377), a Claude run by
    // Anthropic's list price. The provider is read here rather than stored on the run.
    const [src] = await tx.select({ provider: fundingSources.provider, kind: fundingSources.kind }).from(fundingSources).where(eq(fundingSources.id, run.fundingSourceId));
    const delta = await reconcileRunCost(tx, runId, src?.provider ?? null, src?.kind ?? null);
    if (delta === null) return;
    const [eng] = run.engagementId ? await tx.select().from(engagements).where(eq(engagements.id, run.engagementId)) : [];
    const ticketId = run.ticketId ?? run.runTicketId;
    const [ticketRow] = ticketId ? await tx.select({ projectId: tickets.projectId }).from(tickets).where(eq(tickets.id, ticketId)) : [];
    // Engagement work is charged to the requester up to its cap, as the per-turn path does; a negative delta is
    // shared the same way (a correction that lowers the total reduces the requester's charge first).
    const base = {
      fundingSourceId: run.fundingSourceId,
      companyId,
      projectId: ticketRow?.projectId ?? null,
      runId,
      agentId: run.agentId ?? null,
      engagementId: run.engagementId ?? null,
      model: run.model,
      basis: "list_estimate" as const,
      occurredAt: at,
    };
    if (!eng || eng.budgetCapMicros == null) {
      await funding.recordCost({ ...base, costMicros: delta }, tx);
      return;
    }
    // Keep the requester's share within the cap on both an increase and a decrease: only the part already charged to
    // them can be given back, and only the room left can be moved to them.
    const [sum] = await tx
      .select({ total: sql<string>`coalesce(sum(${costEvents.costMicros}), 0)` })
      .from(costEvents)
      .where(and(eq(costEvents.engagementId, eng.id), isNotNull(costEvents.chargedCompanyId)));
    const chargedSoFar = Number(sum?.total ?? 0);
    const left = Math.max(0, eng.budgetCapMicros - chargedSoFar);
    const toRequester = delta > 0 ? Math.min(delta, left) : Math.max(delta, -chargedSoFar);
    if (toRequester !== 0) await funding.recordCost({ ...base, costMicros: toRequester, chargedCompanyId: eng.requesterCompanyId, chargedProjectId: eng.requesterProjectId }, tx);
    const rest = delta - toRequester;
    if (rest !== 0) await funding.recordCost({ ...base, costMicros: rest }, tx);
  }

  /**
   * BOS-3970: prices a run that was moved to a source that can serve (and so price) its model, when its end-of-run cost
   * left it `skipped:no_list_price` on the old account. Only a run still marked unpriced is touched, so a run the end
   * path already priced normally is left alone. The figure is a single `list_estimate` on the serving account; a stale
   * $0 row left on the wrong account is removed so the run never holds two rows. A model the source has no price for is
   * left as the card shows it (never guessed, BOS-3208). Never throws: a failure leaves the row for the start-up pass.
   */
  async function bookMovedRun(tx: Tx, runId: string, fundingSourceId: string, at: Date) {
    try {
      const [run] = await tx.select().from(runs).where(eq(runs.id, runId));
      if (!run || !isUnpricedCheck(run.costCheck) || isInfiniteModel(run.model)) return;
      const [src] = await tx.select({ provider: fundingSources.provider, kind: fundingSources.kind }).from(fundingSources).where(eq(fundingSources.id, fundingSourceId));
      const tokens = { input: run.inputTokens ?? 0, output: run.outputTokens ?? 0, cacheRead: run.cachedReadTokens ?? 0, cacheWrite: run.cachedWriteTokens ?? 0 };
      const fetched = src && DOLLAR_KINDS.includes(src.kind) ? await fetchedPriceFor(tx, src.provider, run.model) : null;
      const costMicros = standardCostMicros(run.model, tokens, src?.provider ?? null, fetched);
      if (costMicros === null || costMicros <= 0) return;
      const existing = await tx.select({ id: costEvents.id, fundingSourceId: costEvents.fundingSourceId, costMicros: costEvents.costMicros }).from(costEvents).where(eq(costEvents.runId, runId));
      if (existing.some((e) => e.fundingSourceId === fundingSourceId && Number(e.costMicros) > 0)) {
        await tx.update(runs).set({ costCheck: "ok" }).where(eq(runs.id, runId));
        return;
      }
      for (const row of existing) await tx.delete(costEvents).where(eq(costEvents.id, row.id));
      const ticketId = run.ticketId ?? run.runTicketId;
      const [ticketRow] = ticketId ? await tx.select({ projectId: tickets.projectId }).from(tickets).where(eq(tickets.id, ticketId)) : [];
      await funding.recordCost(
        {
          fundingSourceId,
          companyId: run.companyId,
          projectId: ticketRow?.projectId ?? null,
          runId,
          agentId: run.agentId ?? null,
          engagementId: run.engagementId ?? null,
          model: run.model,
          inputTokens: tokens.input,
          outputTokens: tokens.output,
          cacheReadTokens: tokens.cacheRead,
          cacheWriteTokens: tokens.cacheWrite,
          costMicros,
          basis: "list_estimate",
          occurredAt: at,
        },
        tx,
      );
      await tx.update(runs).set({ costCheck: "ok" }).where(eq(runs.id, runId));
    } catch (err) {
      console.warn(`moved-run reprice failed for run ${runId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** The first SQLSTATE five-character code found on the error or the errors it wraps, if any. */
  function sqlStateOf(err: unknown): string | null {
    for (let e = err as { code?: unknown; cause?: unknown } | null, i = 0; e && i < 3; e = e.cause as { code?: unknown; cause?: unknown } | null, i++) {
      if (typeof e.code === "string" && /^[0-9A-Z]{5}$/.test(e.code)) return e.code;
    }
    return null;
  }

  /**
   * Whether an error came from the database failing to reach or answer us: Node system codes, or pg's
   * own connection and pool-timeout messages, which carry no code at all. These must always be retried
   * (BOS-584, BOS-606): losing a run.ended leaves a stuck run and losing a run.cost loses spend.
   */
  const TRANSIENT_CODES = new Set(["ECONNRESET", "ECONNREFUSED", "ECONNABORTED", "ETIMEDOUT", "EPIPE", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH"]);
  const TRANSIENT_MESSAGE = /^(?:timeout exceeded when trying to connect|connection terminated unexpectedly|connection terminated due to connection timeout|client has encountered a connection error and is not queryable|cannot use a pool after calling end on the pool|the database system is (?:starting up|shutting down))/i;
  function isTransientConnectionError(err: unknown): boolean {
    for (let e = err as { code?: unknown; message?: unknown; cause?: unknown } | null, i = 0; e && i < 3; e = e.cause as { code?: unknown; message?: unknown; cause?: unknown } | null, i++) {
      if (typeof e.code === "string" && TRANSIENT_CODES.has(e.code)) return true;
      if (typeof e.message === "string" && TRANSIENT_MESSAGE.test(e.message.trim())) return true;
    }
    return false;
  }

  /** A thrown value that isn't an Error at all (a string, null) can't be debugged from a stack, so it is retried a few times then acks. */
  function isClearCodeError(err: unknown): boolean {
    return err instanceof TypeError || err instanceof RangeError || err instanceof SyntaxError;
  }

  /**
   * Whether a database problem is temporary: a connection failure, SQLSTATE 08xxx/40xxx, or any
   * other coded Postgres error. These always roll back and let the runner resend, and are never
   * counted toward the retry cap (BOS-584, BOS-606).
   */
  function isTransientApplyError(err: unknown): boolean {
    const code = sqlStateOf(err);
    if (code !== null) return !/^2[23]/.test(code);
    return isTransientConnectionError(err);
  }

  /** A clear code bug: it fails the same way on every resend, so it is kept, marked and acked at once. */
  function isPermanentApplyError(err: unknown): boolean {
    const code = sqlStateOf(err);
    return code !== null ? /^2[23]/.test(code) : isClearCodeError(err);
  }

  /**
   * Counts one more try at applying this seq and returns the new count, in its own committed
   * transaction so a rolled-back ingest can't lose it (BOS-606).
   */
  async function bumpAttempt(runnerId: string, seq: number): Promise<number> {
    const [row] = await db
      .insert(runnerEventAttempts)
      .values({ runnerId, seq, tries: 1 })
      .onConflictDoUpdate({ target: [runnerEventAttempts.runnerId, runnerEventAttempts.seq], set: { tries: sql`${runnerEventAttempts.tries} + 1` } })
      .returning({ tries: runnerEventAttempts.tries });
    return row?.tries ?? 1;
  }

  /** Forgets a seq's tries once it has landed (applied or skipped for good). */
  async function clearAttempts(runnerId: string, seq: number): Promise<void> {
    await db.delete(runnerEventAttempts).where(and(eq(runnerEventAttempts.runnerId, runnerId), eq(runnerEventAttempts.seq, seq)));
  }

  /**
   * A short, safe description of a failed apply for the activity log (BOS-605): only the SQLSTATE
   * code and the constraint name, never the SQL or its parameter values, which can carry another
   * company's data. Walked through drizzle's wrapped cause, like isPermanentApplyError. Kept to
   * about 200 characters.
   */
  function safeApplyError(err: unknown): string {
    let code: string | undefined;
    let constraint: string | undefined;
    for (let e = err as { code?: unknown; constraint?: unknown; cause?: unknown } | null, i = 0; e && i < 3; e = e.cause as { code?: unknown; constraint?: unknown; cause?: unknown } | null, i++) {
      if (code === undefined && typeof e.code === "string") code = e.code;
      if (constraint === undefined && typeof e.constraint === "string") constraint = e.constraint;
    }
    const parts = [code ? `code ${code}` : null, constraint ? `constraint ${constraint}` : null].filter(Boolean);
    const text = redact(parts.length ? parts.join(", ") : "error of unknown type").replace(/\s+/g, " ").trim();
    return text.slice(0, 200);
  }

  /**
   * The run.update payload as it is stored in runner_events (BOS-1368 security review): the Thinking
   * trace's short input, output and reasoning are redacted here too, so a raw secret can never sit in
   * that table even for a run whose trace is never read, and even from a runner image that predates
   * the runner-side redaction. Every other field is left exactly as the runner sent it.
   */
  function storedEvent(event: RunnerEvent): RunnerEvent {
    if (event.type !== "run.update") return event;
    const u = event.update as Record<string, unknown>;
    if (!u) return event;
    // BOS-4755: the reasoning text is never read back from runner_events (the live Thinking trace uses this event
    // before storage, and the Run page shows only the reasoning marker); store an empty marker so an older runner
    // image sending one event per thought chunk cannot keep growing the table.
    if (u.kind === "reasoning") {
      return { ...event, update: { kind: "reasoning", ...(typeof u.at === "string" ? { at: u.at } : {}) } } as RunnerEvent;
    }
    const redacted: Record<string, unknown> = { ...u };
    let changed = false;
    for (const k of ["inputSummary", "resultSummary", "text", "title"] as const) {
      const v = redacted[k];
      if (typeof v === "string") {
        const r = redact(v);
        if (r !== v) {
          redacted[k] = r;
          changed = true;
        }
      }
    }
    return changed ? ({ ...event, update: redacted } as RunnerEvent) : event;
  }

  /**
   * Applies one newly stored event inside `tx`, so the event insert and its effects commit together
   * and a transient failure rolls the insert back for the runner's resend (BOS-584). Returns the work
   * that must run after the commit because it talks to the outside world (the permission hook may send
   * a verdict over the socket and wake the CEO); it uses its own handle and is safe to repeat.
   */
  async function apply(tx: Tx, runner: Runner, event: RunnerEvent, at: Date): Promise<Array<() => Promise<unknown>>> {
    // Any word from a run counts as a sign of life for stall detection (R32).
    if ("runId" in event && event.runId && event.type !== "run.started") {
      await tx.update(runs).set({ lastEventAt: sql`greatest(${runs.lastEventAt}, ${at.toISOString()}::timestamptz)` }).where(eq(runs.id, event.runId));
    }
    switch (event.type) {
      case "run.started": {
        // BOS-4407: the fence this run got, from its own runner's event only, never above that runner's start-up test.
        // The test is read from the runner's row, not from the event; a runner with no test on record caps the run at "none".
        const [own] = await tx.select({ sandbox: runners.sandbox }).from(runners).where(eq(runners.id, runner.id));
        const fence = capRunFence(event.fence, own?.sandbox);
        await tx
          .insert(runs)
          .values({ id: event.runId, companyId: runner.companyId, agentId: event.agentId, acpSessionId: event.acpSessionId, model: event.model, startedAt: at, lastEventAt: at, fence })
          // The scheduler creates the run row at launch; the runner fills in the session.
          .onConflictDoUpdate({ target: runs.id, set: { acpSessionId: event.acpSessionId, model: event.model, lastEventAt: at, fence } });
        return [];
      }
      case "run.ended":
        const ended = await markEnded(tx, event.runId, at, event.interrupted ? "interrupted" : event.error ? `error: ${event.error}` : event.stopReason, event.usage, event.storeCounted, event.memory);
        if (!ended) {
          // Already ended here (BOS-4404): its tokens and memory are kept and costed, but its outcome stands and its end hooks
          // (chat's "asked again", the scheduler's next launch) have already run once.
          await reconcileEndedRunCost(tx, event.runId, runner.companyId, at);
          return endedAlready();
        }
        // Bring a Claude run's cost to list price when the agent tool's counter priced it at out-of-date rates
        // (BOS-3312). The per-turn run.cost rows stay as recorded; one final adjustment makes the run's total match
        // its tokens at the current price. Only an out-of-band run with a priced model is touched.
        await reconcileEndedRunCost(tx, event.runId, runner.companyId, at);
        // BOS-3970: a run the scheduler moved to a source that can price its model at launch is costed there from its
        // tokens, so it stops reading "no price" after the move. The BOS-3377 reprice already ran (its guard is set)
        // and would not catch a moved row, so the move itself prices it. One row on the serving account, never two.
        if (ended?.fundingSourceId) await bookMovedRun(tx, event.runId, ended.fundingSourceId, at);
        // The cost sanity check (BOS-1866): stored with the run's end; the CEO alert goes out after the commit.
        const costAlert = await checkEndedRun(tx, event.runId);
        // A model with no price on a dollar-measured source (BOS-3383): the first such run raises one fault per source and model.
        const unpriced = await checkUnpricedRun(tx, event.runId);
        return [
          // Whether the run changed anything (BOS-3441): read after the commit and never able to fail the run's end.
          async () => recordRunChangeAfterEnd(db, event.runId, branchHead ?? undefined),
          ...(costAlert && onCostAlert ? [async () => onCostAlert?.(costAlert)] : []),
          ...(unpriced && onUnpricedAlert ? [async () => onUnpricedAlert?.(unpriced)] : []),
        ];
      case "run.cost": {
        if (event.costMicrosDelta === 0) return [];
        const [run] = await tx.select().from(runs).where(eq(runs.id, event.runId));
        // Infinite mode (BOS-279) doesn't spend the plan's credits, so its runs add nothing to any usage or budget
        // reading. The adapter's figure for a free model is a list-price guess, not money spent.
        if (isInfiniteModel(run?.model) || isInfiniteModel(event.model)) return [];
        // The agent tool's guess for a provider Boss Man prices nobody first-party (Synthetic, Ollama Cloud) is not
        // money spent: one 0-token Kimi run recorded $0.32, about 3% of the plan figure (BOS-3208). Drop it here too,
        // for a runner image that still sends it. A Claude model, or a Codex plan run on a gpt-* model, is kept: the
        // model's provider decides, not whether this table happens to price it (the table is Anthropic's prices only).
        const [provider] = event.fundingSourceId ? await tx.select({ provider: fundingSources.provider }).from(fundingSources).where(eq(fundingSources.id, event.fundingSourceId)) : [];
        if (!recordsPlanCost(provider?.provider, run?.model ?? event.model)) return [];
        const [eng] = run?.engagementId ? await tx.select().from(engagements).where(eq(engagements.id, run.engagementId)) : [];
        // The project the run worked on (BOS-1564), so a project spending limit counts it.
        const ticketId = run?.ticketId ?? run?.runTicketId;
        const [ticketRow] = ticketId ? await tx.select({ projectId: tickets.projectId }).from(tickets).where(eq(tickets.id, ticketId)) : [];
        const base = {
          fundingSourceId: event.fundingSourceId,
          companyId: runner.companyId,
          projectId: ticketRow?.projectId ?? null,
          runId: event.runId,
          agentId: run?.agentId ?? null,
          engagementId: run?.engagementId ?? null,
          model: event.model,
          basis: "list_estimate" as const,
          occurredAt: at,
        };
        if (!eng) {
          await funding.recordCost({ ...base, costMicros: event.costMicrosDelta }, tx);
          return [];
        }
        // Engagement work is charged to the requester (R26), up to the engagement's cap;
        // anything past the cap stays with the provider.
        let charged = event.costMicrosDelta;
        if (eng.budgetCapMicros != null) {
          const [sum] = await tx
            .select({ total: sql<string>`coalesce(sum(${costEvents.costMicros}), 0)` })
            .from(costEvents)
            .where(and(eq(costEvents.engagementId, eng.id), isNotNull(costEvents.chargedCompanyId)));
          const left = Math.max(0, eng.budgetCapMicros - Number(sum?.total ?? 0));
          charged = Math.min(event.costMicrosDelta, left);
          if (charged < event.costMicrosDelta) {
            await tx
              .insert(decisions)
              .values({
                companyId: eng.requesterCompanyId,
                kind: "budget",
                question: `"${eng.title}" has used its $${(eng.budgetCapMicros / 1e6).toFixed(2)} cost cap. Further work on it is charged to the providing company.`,
                options: ["Got it"],
                recommendedOption: "Got it",
                // Once per cap: the cap never moves by itself, so a new one is the only way to reach it again.
                dedupeKey: `engagement-cap:${eng.id}:${eng.budgetCapMicros}`,
                context: { type: "question" },
              })
              .onConflictDoNothing();
          }
        }
        if (charged > 0) await funding.recordCost({ ...base, costMicros: charged, chargedCompanyId: eng.requesterCompanyId, chargedProjectId: eng.requesterProjectId }, tx);
        if (event.costMicrosDelta - charged > 0) await funding.recordCost({ ...base, costMicros: event.costMicrosDelta - charged }, tx);
        return [];
      }
      case "run.workspace":
        await tx.update(tickets).set({ branch: event.branch, baseCommit: event.baseCommit }).where(eq(tickets.id, event.ticketId));
        return [];
      case "run.quota": {
        // BOS-4729: tie the reading to the run that produced it; a run started before the source's account changed
        // belongs to the old account and its late reading is ignored.
        const [run] = event.runId ? await tx.select({ startedAt: runs.startedAt }).from(runs).where(eq(runs.id, event.runId)) : [];
        await funding.recordQuotaFromAdapter(event.fundingSourceId, event, tx, run?.startedAt);
        return [];
      }
      case "runner.antigravity": {
        // BOS-3379: the sign-in state and what is left; the lapse card (or its closing) follows after commit (app.ts).
        const r = await funding.recordAntigravity(runner.id, event, tx);
        return r && onGoogleSignin ? [async () => onGoogleSignin?.(runner.companyId, { signedIn: event.signedIn, lapsed: r.lapsed, wasStopped: r.wasStopped, stopped: event.stopped, ownerSignedOut: event.ownerSignedOut })] : [];
      }
      case "runner.chatgpt": {
        // BOS-4885: what the runner says about the owner's ChatGPT sign-in; the card (or its closing) follows after commit.
        const { lapsed } = await recordChatgpt(tx, runner.id, event);
        return onChatgptSignin ? [async () => onChatgptSignin?.(runner.companyId, lapsed)] : [];
      }
      case "run.permission_request":
        // Kept out of the transaction: it may send a verdict over the socket and wake the CEO. Its
        // rows are dedupe-keyed by request id, so re-running it on the resend is harmless.
        return [async () => (await onPermission?.(runner, event)) ?? null];
      case "runner.log":
        // A failed tool-connection preflight is worth a line in the server log (BOS-403). Logged
        // after commit, so a resent (already stored) event doesn't log twice.
        if (event.message.startsWith("mcp-preflight:")) {
          const line = `[runner ${runner.id}] ${event.message}`;
          return [async () => console.warn(line)];
        }
        return [];
      default:
        // run.update and runner.log are stored; later phases act on them.
        return [];
    }
  }

  return {
    /** Creates (or replaces) a company's runner and returns its token, which is shown once. */
    async register(companyId: string): Promise<{ runnerId: string; token: string }> {
      const token = `bmr_${randomBytes(32).toString("base64url")}`;
      const [row] = await db
        .insert(runners)
        .values({ companyId, tokenHash: hashToken(token) })
        .onConflictDoUpdate({ target: runners.companyId, set: { tokenHash: hashToken(token) } })
        .returning();
      return { runnerId: row!.id, token };
    },

    async authenticate(token: string | undefined): Promise<Runner | null> {
      if (!token) return null;
      const [row] = await db.select().from(runners).where(eq(runners.tokenHash, hashToken(token)));
      return row ?? null;
    },

    async lastSeq(runnerId: string): Promise<number> {
      const [row] = await db.select({ m: max(runnerEvents.seq) }).from(runnerEvents).where(eq(runnerEvents.runnerId, runnerId));
      return row?.m ?? 0;
    },

    /** Stores the entry once; effects run only the first time it arrives. Returns false for a duplicate. */
    async ingest(runner: Runner, entry: JournalEntry): Promise<boolean> {
      const at = new Date(entry.at);
      // The event and everything it changes are one transaction (BOS-584): if applying throws, the
      // insert rolls back too, so the runner's resend is a new event and gets applied, not skipped.
      // A data or constraint error (SQLSTATE 22/23) is the exception: it repeats on every resend, and
      // retrying it would stall every later event for this company (acks are cumulative). Then the
      // effect is rolled back and the event is kept, marked and logged, so the stream moves on.
      // An unexplained error is retried MAX_APPLY_ATTEMPTS times before that (BOS-606), so a database
      // blip is never dropped, while a payload bug still can't hold the stream for ever.
      // Tries are counted only when applying fails, in a small transaction of their own that commits
      // on its own. A failed ingest rolls back the whole event transaction, so the count can't live
      // on the event row: a rollback there would take it too, and an event that never applies would
      // be retried for ever. Counting only on failure also means the normal path costs no extra write
      // and a resent event that has already landed leaves nothing behind (BOS-606).
      try {
        // BOS-3485: a run on a model with no price has its price read from the provider now, before the transaction opens,
        // so a slow site never holds a lock and the run's cost is saved with the price. Never throws and waits at most
        // a few seconds; a failed lookup leaves the run unpriced exactly as before and is retried later.
        if (beforeRunEvent && (entry.event.type === "run.started" || entry.event.type === "run.ended")) {
          const ev = entry.event;
          await beforeRunEvent({ type: ev.type, runId: ev.runId, model: ev.type === "run.started" ? ev.model : null }).catch(() => undefined);
        }
        const { inserted, afterCommit } = await db.transaction(async (tx) => {
          const rows = await tx
            .insert(runnerEvents)
            .values({ runnerId: runner.id, seq: entry.seq, type: entry.event.type, payload: storedEvent(entry.event), occurredAt: at })
            .onConflictDoNothing()
            .returning({ id: runnerEvents.id });
          if (rows.length === 0) return { inserted: false, afterCommit: [] as Array<() => Promise<unknown>> };
          // The savepoint separates applying from storing, so a data error can undo only the effects
          // while the event row stays and the stream moves on.
          const work = await tx.transaction((sp) => apply(sp, runner, entry.event, at));
          return { inserted: true, afterCommit: work };
        });
        // Landed (applied): the event and its effects are committed, so any tries are history.
        if (inserted) await clearAttempts(runner.id, entry.seq);
        if (inserted && !quietEnds.has(afterCommit)) {
          // Only outward-facing work (the permission hook) runs after the commit, and it is repeatable.
          for (const step of afterCommit) await step();
          for (const h of syncHooks) await h(runner, entry.event);
          for (const l of listeners) l(runner, entry.event);
        }
        return inserted;
      } catch (err) {
        // A temporary database problem: roll back and let the runner resend. It is never counted
        // toward the cap, so an outage can't burn an event's tries.
        if (isTransientApplyError(err)) throw err;
        // A clear code bug is permanent on the first try. Any other unexplained error might be a
        // payload bug, so it is retried up to MAX_APPLY_ATTEMPTS before being kept and acked. The
        // count is bumped outside the (now rolled-back) event transaction, on its own connection.
        const permanent = isPermanentApplyError(err);
        const tried = permanent ? 1 : await bumpAttempt(runner.id, entry.seq);
        if (!permanent && tried < MAX_APPLY_ATTEMPTS) throw err;
        const skipped = safeApplyError(err);
        // Keep the event without its effects, mark it and ack it so the stream moves on: the insert
        // and the activity row commit together, and the tries are cleared once it has landed.
        await db.transaction(async (tx) => {
          await tx
            .insert(runnerEvents)
            .values({ runnerId: runner.id, seq: entry.seq, type: entry.event.type, payload: storedEvent(entry.event), occurredAt: at })
            .onConflictDoNothing();
          await record(tx, {
            companyId: runner.companyId,
            kind: "runner_event_failed",
            summary: `Runner event ${entry.seq} (${entry.event.type}) could not be applied and was skipped: ${skipped}`,
            detail: { seq: entry.seq, type: entry.event.type, error: skipped, attempts: tried },
            at,
          });
          // A lost cost event is silent otherwise: the run's recorded cost is just short and no tool can say why.
          // BOS-3313 makes the missing per-turn row visible on the run itself, not only in this log.
          if (entry.event.type === "run.cost" || entry.event.type === "run.ended") {
            const runId = (entry.event as { runId?: unknown }).runId;
            if (typeof runId === "string") {
              await record(tx, {
                companyId: runner.companyId,
                kind: "run_cost_lost",
                summary: `A ${entry.event.type} event for run ${runId} could not be recorded (${skipped}), so its cost or turn figures are short.`,
                detail: { seq: entry.seq, type: entry.event.type, runId, error: skipped },
                at,
              });
            }
          }
        });
        await clearAttempts(runner.id, entry.seq);
        return true;
      }
    },

    /**
     * Ends a run from this side when the runner can't (offline, lost, or didn't confirm a
     * cancel): the same marking and listeners as the runner's own run.ended. No-op if already ended.
     * `interrupted` says the run was cut off, not stopped by anyone (a runner that went offline and
     * never reported it): listeners treat it as the runner's own interrupted end and resume it (BOS-574).
     */
    async endRun(runId: string, outcome: string, at: Date = new Date(), how: { interrupted?: boolean } = {}): Promise<boolean> {
      const [run] = await db.select().from(runs).where(and(eq(runs.id, runId), isNull(runs.endedAt)));
      if (!run) return false;
      // BOS-4618: an OpenCode run the server ends after its session opened carries no runner mark, and its store was
      // not read for the turn still open, so mark it not store-counted instead of letting the runner's history file it
      // under the title-call note. A run that never started made no model call and keeps the history fallback.
      let storeCounted: boolean | undefined;
      if (run.agentId && run.acpSessionId) {
        const [agent] = await db.select({ agentKind: agents.agentKind }).from(agents).where(eq(agents.id, run.agentId));
        if (agent?.agentKind === "opencode") storeCounted = false;
      }
      const ended = await db.transaction(async (tx) => markEnded(tx, runId, at, outcome, undefined, storeCounted));
      // Ended by someone else since the read above (BOS-4404): their end already ran the hooks.
      if (!ended) return false;
      await recordRunChangeAfterEnd(db, runId, branchHead ?? undefined);
      const [runner] = await db.select().from(runners).where(eq(runners.companyId, run.companyId));
      const endedRunner = runner ?? ({ companyId: run.companyId } as Runner);
      const event = { type: "run.ended" as const, runId, stopReason: null, error: null, ...(how.interrupted ? { interrupted: true } : {}) };
      // The sync hooks close what the end settles (BOS-217); listeners only read the event and the company.
      for (const h of syncHooks) await h(endedRunner, event);
      for (const l of listeners) l(endedRunner, event);
      return true;
    },

    /** Keeps the runner's latest fence/guard self-test and reconciles owner safety choices under lock (BOS-321, BOS-5083). */
    async recordSandbox(runnerId: string, report: SandboxReport, at: Date) {
      await reconcileSandboxSafety(db, runnerId, report, at, { notify: deps.notify });
    },

    /** Called after the server closes a run the runner doesn't have, so it can be resumed (BOS-583). */
    onLost(listener: (runId: string) => unknown) {
      lostListeners.push(listener);
    },

    /** Test hook: how long after hello the runner's run list is acted on. */
    setLiveRunsDelay(ms: number) {
      liveRunsDelayMs = ms;
    },

    /**
     * Closes this runner's open runs that its hello list leaves out, as "lost: runner doesn't have it",
     * and hands each to the lost listeners to resume (BOS-583). Runs started within the grace period
     * are left alone, measured back from the hello (helloAt), not from when this check runs: a run
     * started just before the hello may not have reached the runner yet. Returns the ids closed.
     * A runner that sent no list never gets here.
     */
    async reconcileLive(runner: Runner, liveRunIds: string[], at: Date = new Date(), helloAt: Date = at): Promise<string[]> {
      const open = await db
        .select({ id: runs.id })
        .from(runs)
        .where(and(eq(runs.companyId, runner.companyId), isNull(runs.endedAt), lt(runs.startedAt, new Date(helloAt.getTime() - LIVE_RUNS_GRACE_MS))));
      const live = new Set(liveRunIds);
      const closed: string[] = [];
      for (const { id: runId } of open) {
        if (live.has(runId)) continue;
        if (!(await this.endRun(runId, "lost: runner doesn't have it", at))) continue;
        closed.push(runId);
        for (const l of lostListeners) await Promise.resolve(l(runId)).catch(() => {});
      }
      return closed;
    },

    /** Waits for the runner to replay anything it finished offline, then reconciles, if it is still connected. */
    reconcileLater(runner: Runner, liveRunIds: string[]) {
      const helloAt = new Date();
      const timer = setTimeout(() => {
        if (!connected.has(runner.id)) return;
        void this.reconcileLive(runner, liveRunIds, new Date(), helloAt).catch(() => {});
      }, liveRunsDelayMs);
      timer.unref();
    },

    async touch(runner: Runner, imageVersion: string | null, harnessVersions?: Record<string, string>, imageCommit?: string, toolchain?: { fingerprint: string; tools: Record<string, string> }, features?: string[]) {
      // An older runner sends none: keep what we last knew rather than blanking it. A new image with no
      // commit (built outside a checkout) clears the old one, so a stale commit never vouches for it (BOS-764).
      const [before] = await db.select({ commit: runners.imageCommit }).from(runners).where(eq(runners.id, runner.id));
      const next = imageCommit?.toLowerCase() ?? null;
      await db.update(runners).set({ lastSeenAt: new Date(), imageVersion, imageCommit: next, toolchain: toolchain ?? null, ...(harnessVersions ? { harnessVersions } : {}) }).where(eq(runners.id, runner.id));
      // BOS-3540: keep when this runner's OpenCode major changed, so a run is judged by the version that served it.
      if (harnessVersions) await recordOpencodeMajor(db, runner.id, opencodeMajor(harnessVersions.opencode)).catch(() => {});
      // BOS-4508: keep since when this runner counts OpenCode runs from OpenCode's own store, so the Funding note
      // does not call store-counted 1.x runs last-call-only (they miss only the one title call per session).
      await recordOpencodeStore(db, runner.id, !!features?.includes(OPENCODE_STORE_USAGE_FEATURE)).catch(() => {});
      // BOS-1161: a hello that brings a different image commit is a finished rebuild; the caller flags the cards it makes moot.
      return { imageChanged: !!next && next !== (before?.commit ?? null) };
    },

    /**
     * BOS-3995: a harness installed after hello (Google's agy, on the first sign-in) sends the whole
     * tool-version list again. server_status reads these from the row, so an update here is enough;
     * nothing else about the runner changes.
     */
    async updateHarnessVersions(runner: Runner, harnessVersions: Record<string, string>) {
      await db.update(runners).set({ harnessVersions }).where(eq(runners.id, runner.id));
    },

    /**
     * A runner said hello with its boot id (BOS-352). A new id means the process restarted, which
     * silently kills any background check an agent started. The checks parked on a schedule_check
     * keep their booked time (BOS-1075): pulling them forward here fired every pending check on
     * every restart, so a deploy check booked for later went off seven times in a day. Mark them
     * instead, so the wake at its own time still says the runner restarted; runs cut off are
     * resumed by the recovery sweep. A reconnect (same id) changes nothing.
     */
    async bootSeen(runner: Runner, bootId: string | undefined, hello: Omit<HelloRestart, "bootId"> = {}): Promise<number> {
      if (!bootId || bootId === runner.bootId) return 0;
      failPending(runner.id, "The runner restarted while this was running.");
      const at = new Date();
      // A runner with no boot id on record (new, or older than BOS-352) can't be told apart from a reconnect.
      if (runner.bootId) restartedAt.set(runner.id, at.getTime());
      await db.update(runners).set({ bootId }).where(eq(runners.id, runner.id));
      // Why it restarted, for the feed and server_status (BOS-594). A failure here must not stop the marking below.
      try {
        const last = await recordRestart(db, runner, { bootId, ...hello }, { firstBoot: !runner.bootId, at });
        if (runner.bootId) for (const l of [...restartListeners]) void Promise.resolve(l(runner, last)).catch(() => {});
      } catch {
        /* the restart still happened; only its reason is lost */
      }
      const pending = await db
        .select({ id: tickets.id })
        .from(tickets)
        .where(and(eq(tickets.companyId, runner.companyId), isNotNull(tickets.monitorAt), gt(tickets.monitorAt, at), isNotNull(tickets.assigneeAgentId)));
      if (!pending.length) return 0;
      await db.update(tickets).set({ monitorRestartAt: at }).where(inArray(tickets.id, pending.map((p) => p.id)));
      return pending.length;
    },

    connect(runnerId: string, send: CommandSender, feats: string[] = []) {
      connected.set(runnerId, send);
      connectedAt.set(runnerId, Date.now());
      features.set(runnerId, feats);
      for (const l of [...connectListeners]) void Promise.resolve(l(runnerId)).catch(() => {});
      // BOS-2459: the connection history; a failed write only loses one row of it.
      const opened = openConnection(db, runnerId).catch(() => null);
      return () => {
        if (connected.get(runnerId) === send) {
          const at = new Date();
          void opened.then((rowId) => (rowId ? closeConnection(db, rowId, at) : undefined)).catch(() => {});
          connected.delete(runnerId);
          failPending(runnerId, "The runner disconnected while this was running.");
        }
      };
    },

    /** Whether the connected runner said it can do this (hello.features). */
    can: (runnerId: string, feature: (typeof RUNNER_FEATURES)[number]) => !!features.get(runnerId)?.includes(feature),

    send(runnerId: string, command: RunnerCommand): boolean {
      return connected.get(runnerId)?.(command) ?? false;
    },

    isConnected: (runnerId: string) => connected.has(runnerId),

    /**
     * Whether the runner (re)connected in the last few minutes, so it is probably mid-swap: runs
     * queued behind it are still being started and "never started" alerts can wait.
     */
    isSettling: (runnerId: string, at: Date = new Date()) => at.getTime() - (connectedAt.get(runnerId) ?? -Infinity) < RUNNER_SETTLE_MS,

    /**
     * When this server saw the runner's current process start, if it saw a restart (BOS-579). A run
     * that began before then was on the old process: the new one can't carry it on or report on it.
     */
    restartedAt: (runnerId: string) => (restartedAt.has(runnerId) ? new Date(restartedAt.get(runnerId)!) : null),

    connectedSince: (runnerId: string) => (connectedAt.has(runnerId) && connected.has(runnerId) ? new Date(connectedAt.get(runnerId)!) : null),

    /**
     * Resolves true once the runner is connected (at once if it already is), false after maxMs.
     * A runner swap takes minutes; callers wait here instead of using up their retries (DR-014).
     */
    waitConnected(runnerId: string, maxMs: number): Promise<boolean> {
      if (connected.has(runnerId)) return Promise.resolve(true);
      return new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => {
          connectListeners.splice(connectListeners.indexOf(listener), 1);
          resolve(false);
        }, maxMs);
        const listener = (id: string) => {
          if (id !== runnerId) return;
          clearTimeout(timer);
          connectListeners.splice(connectListeners.indexOf(listener), 1);
          resolve(true);
        };
        connectListeners.push(listener);
      });
    },

    /** Sends a request command and waits for the runner's reply. */
    request<T>(runnerId: string, build: (requestId: string) => RunnerCommand, timeoutMs = 15_000): Promise<T> {
      const requestId = randomBytes(12).toString("base64url");
      const raw = build(requestId);
      const needsRepoUrl =
        (REPO_URL_COMMAND_TYPES as readonly string[]).includes(raw.type) &&
        "projectId" in raw &&
        typeof raw.projectId === "string" &&
        !("repoUrl" in raw && raw.repoUrl);
      if (!needsRepoUrl) {
        return new Promise<T>((resolve, reject) => {
          const timer = setTimeout(() => {
            pending.delete(requestId);
            reject(new RunnerTimeout());
          }, timeoutMs);
          pending.set(requestId, { resolve: resolve as (d: unknown) => void, reject, timer, runnerId });
          if (!connected.get(runnerId)?.(raw)) {
            clearTimeout(timer);
            pending.delete(requestId);
            reject(new RunnerGone("The company's runner is offline."));
          }
        });
      }
      if (!connected.has(runnerId)) return Promise.reject(new RunnerGone("The company's runner is offline."));
      return new Promise<T>((resolve, reject) => {
        // BOS-4840: attach the project's current saved repoUrl (scoped to this runner's company) on the way out so
        // every remote-touching job picks up a repo-address change without every call site passing it by hand.
        let settled = false;
        const timer = setTimeout(() => {
          settled = true;
          pending.delete(requestId);
          reject(new RunnerTimeout());
        }, timeoutMs);
        pending.set(requestId, {
          resolve: (d: unknown) => {
            settled = true;
            resolve(d as T);
          },
          reject: (err: Error) => {
            settled = true;
            reject(err);
          },
          timer,
          runnerId,
        });
        void db
          .select({ repoUrl: projects.repoUrl })
          .from(projects)
          .innerJoin(runners, eq(runners.companyId, projects.companyId))
          .where(and(eq(projects.id, raw.projectId), eq(runners.id, runnerId)))
          .then(
            ([row]) => {
              if (settled) return;
              const repoUrl = row?.repoUrl?.trim() || undefined;
              const cmd = repoUrl ? ({ ...raw, repoUrl } as RunnerCommand) : raw;
              if (!connected.get(runnerId)?.(cmd)) {
                settled = true;
                clearTimeout(timer);
                pending.delete(requestId);
                reject(new RunnerGone("The company's runner is offline."));
              }
            },
            (err) => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              pending.delete(requestId);
              reject(err instanceof Error ? err : new Error(String(err)));
            },
          );
      });
    },

    /**
     * Asks a runner how its add-ons are (docs/12) and keeps the answer. When it changes, the
     * "skill held back" notices for that runner are cleared, so a later breakage is told again.
     */
    async checkAddons(runnerId: string) {
      if (!this.isConnected(runnerId) || !this.can(runnerId, "addons")) return null;
      const report = z.array(AddonReport).max(50).parse(await this.request<unknown>(runnerId, (requestId) => ({ type: "addons.check", requestId }), 60_000));
      const [before] = await db.select({ addons: runners.addons }).from(runners).where(eq(runners.id, runnerId));
      if (JSON.stringify(before?.addons ?? null) === JSON.stringify(report)) return report;
      await db.update(runners).set({ addons: report }).where(eq(runners.id, runnerId));
      await db.delete(settings).where(like(settings.key, `addon-missing:${runnerId}:%`));
      return report;
    },

    /** Every connected runner's add-ons, for the background loop. */
    async checkAllAddons() {
      for (const runnerId of [...connected.keys()]) await this.checkAddons(runnerId).catch(() => null);
    },

    /**
     * BOS-4404: a run still setting up said which step it is on (run.setup). Kept on the run only while it has neither
     * started nor ended, for the run's own company; the never-started sweep reads it. Not behind the event queue, so a
     * runner whose events wait there still shows it is alive.
     */
    async setupSeen(runner: Runner, runId: string, step: string, at = new Date()) {
      await db
        .update(runs)
        .set({ setupStep: step, setupAt: at })
        .where(and(eq(runs.id, runId), eq(runs.companyId, runner.companyId), isNull(runs.endedAt), isNull(runs.lastEventAt)));
    },

    /** Delivers a runner's reply to whoever asked. */
    resolveReply(reply: { requestId: string; ok: boolean; data?: unknown; error?: string }) {
      const p = pending.get(reply.requestId);
      if (!p) return;
      pending.delete(reply.requestId);
      clearTimeout(p.timer);
      if (reply.ok) p.resolve(reply.data);
      else p.reject(new Error(reply.error ?? "The runner couldn't do that."));
    },

    /** Where the cost sanity check's CEO alert goes (BOS-1866); app.ts gives it the alert ladder. */
    setCostAlertHook(hook: (alert: { companyId: string; question: string }) => Promise<unknown>) {
      onCostAlert = hook;
    },
    /** Where the unpriced-model fault goes (BOS-3383); app.ts gives it the stuck-work ledger's fault writer. */
    setPriceLookupHook(hook: (ev: { type: "run.started" | "run.ended"; runId: string; model?: string | null }) => Promise<unknown>) {
      beforeRunEvent = hook;
    },
    setUnpricedAlertHook(hook: (finding: UnpricedFinding) => Promise<unknown>) {
      onUnpricedAlert = hook;
    },
    /** BOS-3379: a Google agy reading after it is stored. */
    setGoogleSigninHook(hook: (companyId: string, reading: GoogleReading) => Promise<unknown>) {
      onGoogleSignin = hook;
    },
    /** BOS-4885: a runner's ChatGPT reading after it is stored, and whether it was a lapse. */
    setChatgptSigninHook(hook: (companyId: string, lapsed: boolean) => Promise<unknown>) {
      onChatgptSignin = hook;
    },
    setBranchHead(reader: (ticketId: string) => Promise<string | null>) {
      branchHead = reader;
    },

    setPermissionHook(hook: PermissionHook) {
      onPermission = hook;
    },

    /** Called whenever a runner (re)connects, e.g. to re-send verdicts it missed. */
    onConnect(listener: (runnerId: string) => unknown) {
      connectListeners.push(listener);
    },

    /** Called once per runner restart (a new boot id after a known one), with its recorded reason (BOS-594). */
    onRestart(listener: (runner: Runner, last: LastRestart) => unknown) {
      restartListeners.push(listener);
    },

    /** Called when a reconnecting runner lists the permission requests it's still waiting on. */
    onResume(listener: (runner: Runner, pending: Array<{ runId: string; requestId: string }>) => unknown) {
      resumeListeners.push(listener);
    },
    async resumed(runner: Runner, pending: Array<{ runId: string; requestId: string }>) {
      for (const l of resumeListeners) await l(runner, pending);
    },

    /** Called after each newly stored event's effects are applied. */
    onEvent(listener: (runner: Runner, event: RunnerEvent) => void) {
      listeners.push(listener);
    },

    /** Called and awaited after each newly stored event's effects are applied, before the event is acknowledged. */
    onEventSync(hook: (runner: Runner, event: RunnerEvent) => Promise<unknown>) {
      syncHooks.push(hook);
    },
  };
}
