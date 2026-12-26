// DR-099 (BOS-4676): whether a company's routine work may start on a shared subscription now. The scheduler asks before each
// routine start. The figures come from plan-share.ts, the same as the Funding card's; the rule is share-lending.ts. It never
// stops a run that is going, and when it can't tell (no weekly reading, a failed read) it holds nothing.
import { and, eq, gt, gte, isNotNull, isNull, like, lte, or, sql } from "drizzle-orm";
import { countsOnMeter, meterStanding, SHARE_HELD_LIKE, shareHeldReason, shareHoldEnds, shareReachedLine, type MeterInput, type MeterStanding, type ShareHold } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { activity, costEvents, fundingSources, runs, wakes } from "../db/schema.js";
import { record } from "./activity.js";
import { readFundingShares, type FundingSharesView } from "./funding-shares.js";
import { weeklyMeters } from "./plan-share.js";
import { servedBy } from "./served-account.js";

type Source = typeof fundingSources.$inferSelect;

/** How old the month of runs may be. The shares, the runs going and the clock are read fresh on every pass. */
const METERS_MAX_AGE_MS = 60_000;
const FAIL_LOG_MS = 60_000;
/** A company's typical run is learned from this many days. */
const TYPICAL_DAYS = 14;
const WEEK_MS = 7 * 86_400_000;
export const SHARE_REACHED_KIND = "share_reached";

/** Shares hold work on Claude subscriptions only, until the other plans' weekly readings are proven (BOS-4678). */
export const sharesHoldOn = (source: Pick<Source, "kind" | "provider">): boolean => source.kind === "subscription" && source.provider === "anthropic";

export type ShareCheck =
  | { share: "inside" | "borrow" }
  /** `until`: the weekly reset, when it is worked out afresh at the latest. */
  | { share: "held"; hold: ShareHold; until: Date };

type Learned = { at: Date; meters: MeterInput[]; /** The middle cost of a company's runs on the plan, by company id. */ typical: Map<string, number>; /** The same over every company, for one with no costed run there yet. */ planTypical: number };

async function learn(db: Db, source: Source, at: Date, knownMeters?: MeterInput[]): Promise<Learned> {
  const meters = knownMeters ?? (await weeklyMeters(db, source, at));
  const perRun = db
    .select({ companyId: costEvents.companyId, cost: sql<number>`sum(${costEvents.costMicros})::float8`.as("cost") })
    .from(costEvents)
    .where(and(eq(costEvents.fundingSourceId, source.id), gte(costEvents.occurredAt, new Date(at.getTime() - TYPICAL_DAYS * 86_400_000)), lte(costEvents.occurredAt, at), isNotNull(costEvents.runId)))
    .groupBy(costEvents.companyId, costEvents.runId)
    .as("per_run");
  const rows = await db
    .select({ companyId: sql<string | null>`${perRun.companyId}`, typical: sql<number>`percentile_cont(0.5) within group (order by ${perRun.cost})` })
    .from(perRun)
    .where(gt(perRun.cost, 0))
    .groupBy(sql`rollup(${perRun.companyId})`); // one row a company, and one with no company: the whole plan
  const typical = new Map(rows.flatMap((r) => (r.companyId ? [[r.companyId, Number(r.typical)] as const] : [])));
  return { at, meters, typical, planTypical: Number(rows.find((r) => !r.companyId)?.typical ?? 0) };
}

/**
 * The runs the meters above don't show in full, each as what it will likely still add: a typical run of its company less
 * what it had recorded when the meters were read. A run that ended since that read counts too, for its last cost isn't there.
 */
async function goingRuns(db: Db, sourceId: string, { at, typical, planTypical }: Learned) {
  // Table names written out: drizzle leaves them off in a one-table select, and then `run_id = id` compares two cost_events columns.
  const recorded = sql<number>`coalesce((select sum(c.cost_micros) from cost_events c where c.run_id = runs.id and c.occurred_at <= ${at.toISOString()}::timestamptz), 0)::float8`;
  const rows = await db.select({ companyId: runs.companyId, model: runs.model, recorded }).from(runs).where(and(or(isNull(runs.endedAt), gt(runs.endedAt, at)), servedBy(sourceId)));
  return rows.map((r) => ({ companyId: r.companyId, model: r.model, weight: Math.max(0, (typical.get(r.companyId) ?? planTypical) - Number(r.recorded)) }));
}

type Going = Awaited<ReturnType<typeof goingRuns>>;

/** The weekly meters not switched off, with each company's standing from the hold's own rule. Shared so the card and
 * the hold can't drift apart (BOS-4676, BOS-4677). */
function standingsFor(source: Source, view: FundingSharesView, t: Date, holdAt: number, l: Learned, going: Going): MeterStanding[] {
  const plan = {
    holdAt: holdAt * 100,
    lending: view.lending,
    shares: Object.fromEntries(view.shares.map((s) => [s.companyId, s.percent])),
    companies: [...view.shares, ...view.noShare].map((c) => c.companyId),
  };
  const off = new Set(source.quotaDisabledWindows ?? []);
  return l.meters.filter((m) => !off.has(m.window)).flatMap((m) => meterStanding({ ...m, now: t }, plan, going) ?? []);
}

/**
 * Where each company stands on each weekly meter of a plan with saved shares, worked out exactly as the hold reads it
 * (BOS-4676): including the runs going now, the careful rate since an old reading and the doubt margin. The Funding
 * card uses this so it never works out "held" or the row figures again (BOS-4677). Pass `meters` when the caller
 * has just read them, so the month of runs isn't read twice.
 */
export async function shareStandings(db: Db, source: Source, view: FundingSharesView, now: Date, meters?: MeterInput[]): Promise<MeterStanding[]> {
  if (!sharesHoldOn(source) || !view.shares.length) return [];
  const l = await learn(db, source, now, meters);
  const going = await goingRuns(db, source.id, l);
  return standingsFor(source, view, now, source.quotaHoldAt ?? 0.95, l, going);
}

export function shareHolds(db: Db, defaultHoldAt: number, log?: (msg: string) => void) {
  // lost on restart, harmless because it only saves reading a month of runs again within a minute; every hold is worked out
  // from stored rows, so the first pass after a restart gives the same answer.
  const learned = new Map<string, Learned>();
  // lost on restart, harmless because it only keeps a read that goes on failing to one log line a minute per plan.
  const failLogged = new Map<string, number>();

  /** One scheduling pass: each subscription is worked out once, and again after a start on it. */
  return function pass(t: Date) {
    // not state: these four are locals of one pass
    const views = new Map<string, FundingSharesView | null>();
    const standings = new Map<string, MeterStanding[]>();
    const failed = new Set<string>();
    const noted = new Set<string>();

    async function standingsOf(source: Source, view: FundingSharesView): Promise<MeterStanding[]> {
      const known = standings.get(source.id);
      if (known) return known;
      let l = learned.get(source.id);
      const age = l ? t.getTime() - l.at.getTime() : NaN;
      if (!l || !(age >= 0 && age <= METERS_MAX_AGE_MS)) learned.set(source.id, (l = await learn(db, source, t)));
      const going = await goingRuns(db, source.id, l);
      const out = standingsFor(source, view, t, source.quotaHoldAt ?? defaultHoldAt, l, going);
      standings.set(source.id, out);
      return out;
    }

    return {
      /**
       * Where a run of this company on this model stands on one subscription; null when shares decide nothing there.
       * `windows`: the limits in the account's latest report, so one it stopped reporting never holds.
       */
      async check(source: Source, windows: readonly string[], companyId: string, model: string | null): Promise<ShareCheck | null> {
        if (!sharesHoldOn(source) || failed.has(source.id)) return null;
        try {
          if (!views.has(source.id)) views.set(source.id, await readFundingShares(db, source.id));
          const view = views.get(source.id);
          if (!view?.shares.length) return null;
          const counted = (await standingsOf(source, view)).filter((m) => windows.includes(m.window) && countsOnMeter(m.window, model, windows)).flatMap((m) => (m.companies[companyId] ? [{ ...m.companies[companyId], until: m.weekEndsAt }] : []));
          // Held on several weekly limits: the one that ends last decides.
          const held = counted.filter((c) => c.held).sort((a, b) => b.until.getTime() - a.until.getTime())[0];
          if (!held) return { share: counted.every((c) => c.inside) ? "inside" : "borrow" };
          const own = view.shares.find((s) => s.companyId === companyId);
          const company = (own ?? view.noShare.find((c) => c.companyId === companyId))!.name;
          const why = own ? (own.percent > 0 ? held.held! : "zero_share") : view.total >= 100 ? "all_shared" : "no_share";
          return { share: "held", until: held.until, hold: { company, plan: source.name, why, lending: view.lending } };
        } catch (err) {
          failed.add(source.id);
          if (!(t.getTime() - (failLogged.get(source.id) ?? -Infinity) < FAIL_LOG_MS)) {
            failLogged.set(source.id, t.getTime());
            log?.(`working out the shares of ${source.name} failed, so they hold nothing on this pass: ${(err as Error).message}`);
          }
          return null;
        }
      },

      /** A run started on this subscription: the next check counts it. */
      started(sourceId: string | null | undefined) {
        if (sourceId) standings.delete(sourceId);
      },

      /** The activity line a company gets once per subscription and week, read back from the stored line, so a restart doesn't repeat it. */
      async note(source: Source, companyId: string, check: Extract<ShareCheck, { share: "held" }>) {
        const key = `${source.id}:${companyId}`;
        if (noted.has(key)) return;
        noted.add(key);
        const [told] = await db
          .select({ id: activity.id })
          .from(activity)
          .where(and(eq(activity.companyId, companyId), gte(activity.at, new Date(t.getTime() - WEEK_MS)), eq(activity.kind, SHARE_REACHED_KIND), sql`${activity.detail}->>'fundingSourceId' = ${source.id}`, sql`${activity.detail}->>'weekEndsAt' > ${t.toISOString()}`))
          .limit(1);
        if (!told) await record(db, { companyId, kind: SHARE_REACHED_KIND, summary: shareReachedLine(check.hold), detail: { fundingSourceId: source.id, weekEndsAt: check.until.toISOString() }, at: t });
      },
    };
  };
}

/** Agents whose routine work waits for their company's share: the sweeps that look for forgotten work leave it alone, for it starts by itself. */
export async function shareHeldAgentIds(db: Db, companyId?: string): Promise<Set<string>> {
  const rows = await db
    .selectDistinct({ agentId: wakes.agentId })
    .from(wakes)
    .where(and(eq(wakes.status, "deferred"), like(wakes.statusReason, SHARE_HELD_LIKE), companyId ? eq(wakes.companyId, companyId) : undefined));
  return new Set(rows.map((r) => r.agentId));
}

/**
 * One hold out of the accounts a wake could have used, naming every account held for the same cause. The first account's
 * words, or the first whose hold ends by itself, so the owner isn't told the work can't start when another account frees it.
 */
export function shareHoldOf(held: ReadonlyArray<Extract<ShareCheck, { share: "held" }>>): string {
  const { hold } = held.find((h) => shareHoldEnds(h.hold)) ?? held[0]!;
  const plans = held.filter((h) => h.hold.why === hold.why && h.hold.lending === hold.lending).map((h) => h.hold.plan);
  return shareHeldReason({ ...hold, plan: plans.length > 1 ? `${plans.slice(0, -1).join(", ")} and ${plans.at(-1)}` : plans[0]! });
}
