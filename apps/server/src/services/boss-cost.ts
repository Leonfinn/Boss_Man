// Boss Man's own calls to a paid model, recorded as cost (BOS-3334). The wiki's meaning search embeds on a
// company's saved provider, the optional second opinion asks a model about a permission card, and the meaning
// searches over tickets and owner answers embed on the same provider — none of them is an agent run, so before
// this their spend never reached Settings → Funding. Each call records one cost row against the funding source
// that holds its key, labelled by the caller ("Wiki search embeddings", "Permission second opinion"), priced from
// the provider's own figure where the reply gives one and otherwise from a known price list (never a guess: a
// model with no price is recorded with its tokens and no cost, the BOS-3208 rule).
//
// Writes are batched: a burst of embedding calls is buffered and inserted in one statement after a short wait,
// so a page re-index doesn't open one statement per section. Failure is silent (a logged line, never thrown into
// a wiki write or a permission card); the next call tries again. The buffered rows are flushed on shutdown.
import { and, eq } from "drizzle-orm";
import { embeddingPriceFor } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { costEvents, fundingSources, secretGrants } from "../db/schema.js";
import type { BossCaller, BossTokens } from "@boss-man/shared";

export type BossCall = {
  companyId: string;
  caller: BossCaller;
  model: string | null;
  /**
   * The key's secret id, when the caller knows it: that funding source is used. Else the provider is looked
   * up by `provider` and, failing that, the company's grant of `envName` (OpenRouter, and so on) is used.
   */
  secretId?: string | null;
  provider?: string | null;
  envName?: string | null;
  /** What the provider charged, if it said (micro-dollars); takes precedence over tokens × price list. */
  providerMicros?: number | null;
  /** The call's tokens; an input-only figure for an embedding. */
  tokens?: BossTokens | null;
  /** Which price list prices the tokens when the provider gave no money: "embedding" (an embedding model's input rate). */
  kind?: "chat" | "embedding";
};

/** What the provider returned plus the tokens Boss Man counted, so a caller only builds the call once. */
export type BossUsage = { providerMicros?: number | null; tokens?: BossTokens | null };

/** How many rows a single batch will write; a bigger burst becomes more statements, not an unbounded one. */
export const BOSS_CALL_BATCH = 500;
/** How long a cost row waits in the buffer, so a burst of embedding calls is one insert (BOS-3334). */
export const BOSS_CALL_FLUSH_MS = 2_000;
/**
 * How long a found funding source is reused before it is looked up again. Short, because the owner can move a
 * key between funding sources (or add the source after the key was already in use) and the row must follow
 * (BOS-3334 review).
 */
export const BOSS_CALL_SOURCE_TTL_MS = 60_000;

type Pending = typeof costEvents.$inferInsert;

/**
 * The cost in micro-dollars for a call: the provider's own figure, else tokens × the price list, else null
 * (a model with no known price: the row keeps its tokens and records no cost). An embedding prices its input
 * tokens only.
 */
export function bossCallCost(call: BossCall): number | null {
  if (call.providerMicros != null && Number.isFinite(call.providerMicros)) return Math.max(0, Math.round(call.providerMicros));
  if (!call.tokens) return null;
  if (call.kind === "embedding") {
    const perMillion = embeddingPriceFor(call.model);
    return perMillion === null ? null : Math.round(call.tokens.input * perMillion);
  }
  return null;
}

export function bossCostService(db: Db, deps: { log?: (m: string) => void; flushMs?: number; sourceTtlMs?: number; now?: () => number } = {}) {
  const log = deps.log ?? (() => {});
  const flushMs = deps.flushMs ?? BOSS_CALL_FLUSH_MS;
  const sourceTtlMs = deps.sourceTtlMs ?? BOSS_CALL_SOURCE_TTL_MS;
  const now = deps.now ?? (() => Date.now());
  // shortcut: the batch lives in this process; lost on restart, harmless because a few cents of a burst is not worth a job table.
  let buffer: Pending[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  // shortcut: a found funding source is reused for a short while (BOSS_CALL_SOURCE_TTL_MS); a "not found" is never
  // cached, because the owner may add the source after the key was already in use (BOS-3334 review).
  const sourceCache = new Map<string, { id: string; at: number }>();
  // A warning per company and caller, not one per embedding batch, for the owner who has no funding source yet.
  // lost on restart, harmless because the worst case is one extra warning line per company and caller after a restart.
  const warnedMissing = new Set<string>();

  /** The id of the funding source that holds the key: by its secret, then the provider, then the company's grant. */
  async function sourceFor(call: BossCall): Promise<string | null> {
    const cacheKey = `${call.secretId ?? ""}|${call.provider ?? ""}|${call.envName ?? ""}|${call.companyId}`;
    const hit = sourceCache.get(cacheKey);
    if (hit && now() - hit.at < sourceTtlMs) return hit.id;
    if (hit) sourceCache.delete(cacheKey);
    let id: string | null = null;
    if (call.secretId) {
      const [bySecret] = await db.select({ id: fundingSources.id }).from(fundingSources).where(eq(fundingSources.secretId, call.secretId)).limit(1);
      id = bySecret?.id ?? null;
    }
    if (!id && call.provider) {
      const [byProvider] = await db
        .select({ id: fundingSources.id })
        .from(fundingSources)
        .where(eq(fundingSources.provider, call.provider as typeof fundingSources.$inferSelect.provider))
        .orderBy(fundingSources.createdAt)
        .limit(1);
      id = byProvider?.id ?? null;
    }
    if (!id && call.envName) {
      // A company's key lives in a secret grant under its env name; find the funding source that points at that secret.
      const [byGrant] = await db
        .select({ id: fundingSources.id })
        .from(secretGrants)
        .innerJoin(fundingSources, eq(fundingSources.secretId, secretGrants.secretId))
        .where(and(eq(secretGrants.companyId, call.companyId), eq(secretGrants.envName, call.envName)))
        .orderBy(fundingSources.createdAt)
        .limit(1);
      id = byGrant?.id ?? null;
    }
    // Never cache a miss: the source may be added, or the key moved, at any time (BOS-3334 review).
    if (id) sourceCache.set(cacheKey, { id, at: now() });
    return id;
  }

  async function flush() {
    if (timer) (clearTimeout(timer), (timer = null));
    const rows = buffer;
    buffer = [];
    if (!rows.length) return;
    try {
      for (let i = 0; i < rows.length; i += BOSS_CALL_BATCH) await db.insert(costEvents).values(rows.slice(i, i + BOSS_CALL_BATCH));
    } catch (err) {
      // A cached source can go stale (deleted, or its key moved) and a foreign-key failure would drop whole
      // batches until a restart: clear it so the next call looks the source up again (BOS-3334 review).
      sourceCache.clear();
      log(`boss call cost: could not record ${rows.length} row(s): ${(err as Error).message}`);
    }
  }

  function schedule() {
    if (timer) return;
    timer = setTimeout(() => void flush(), flushMs);
    timer.unref?.();
  }

  return {
    /**
     * Records one call Boss Man made itself (BOS-3334). Never throws and never logs the key: a failed write is
     * a short logged line and the next call tries again. Returns nothing; the caller carries on whatever happens.
     */
    async record(call: BossCall): Promise<void> {
      try {
        const fundingSourceId = await sourceFor(call);
        if (!fundingSourceId) {
          // Once per company and caller, not once per embedding batch (BOS-3334 review).
          const warnKey = `${call.companyId}|${call.caller}`;
          if (!warnedMissing.has(warnKey)) {
            warnedMissing.add(warnKey);
            log(`boss call cost: no funding source holds the key for ${call.caller} (company ${call.companyId}); will record once one does`);
          }
          return;
        }
        warnedMissing.delete(`${call.companyId}|${call.caller}`);
        const micros = bossCallCost(call);
        buffer.push({
          fundingSourceId,
          companyId: call.companyId,
          caller: call.caller,
          model: call.model ?? null,
          inputTokens: call.tokens?.input ?? null,
          outputTokens: call.tokens?.output ?? null,
          costMicros: micros ?? 0,
          basis: "list_estimate",
          occurredAt: new Date(),
        });
        if (buffer.length >= BOSS_CALL_BATCH) void flush();
        else schedule();
      } catch (err) {
        log(`boss call cost: ${(err as Error).message}`);
      }
    },
    flush,
  };
}

export type BossCost = ReturnType<typeof bossCostService>;
