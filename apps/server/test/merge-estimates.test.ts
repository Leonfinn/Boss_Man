import { afterEach, describe, expect, it } from "vitest";
import { openPglite } from "../src/db/client.js";
import { companies } from "../src/db/schema.js";
import { EMPTY_ESTIMATES, ESTIMATE_STALE_MS, estimateAccuracy, estimateRecordText, estimateStatus, mergeEstimateService, stepEstimates, type EstimateObservation, type EstimateStore, type SettledEstimate } from "../src/services/merge-estimates.js";
import { mergeJamService } from "../src/services/merge-jam.js";
import { mergeLineHealth, slowText } from "../src/services/merge-line-health.js";

// BOS-3477: the merge queue's estimate is stored when made and settled against the real landing; the last 10 decide whether
// the banner may show a time. The 3 Dec case: 3 tickets covered of 10 in the line, the time read as if it covered all 10.

const T0 = new Date("2026-12-03T19:05:00Z");
const at = (min: number) => new Date(T0.getTime() + min * 60_000).toISOString();
const cover = (...ids: string[]) => ids.map((ticketId) => ({ ticketId, ref: `BOS-${ticketId}` }));
const obs = (extra: Partial<EstimateObservation> = {}): EstimateObservation => ({ now: T0, lineIds: ["1", "2", "3"], covered: cover("1", "2", "3"), clearAt: at(43), landed: [], ...extra });
const settled = (gapMin: number | null, extra: Partial<SettledEstimate> = {}): SettledEstimate => ({
  madeAt: at(0),
  predictedAt: at(40),
  tickets: ["1"],
  refs: ["BOS-1"],
  settledAt: at(40 + (gapMin ?? 0)),
  how: gapMin === null ? "left" : "landed",
  actualAt: gapMin === null ? null : at(40 + gapMin),
  gapMin,
  ...extra,
});
const store = (...gaps: Array<number | null>): EstimateStore => ({ open: null, settled: gaps.map((g) => settled(g)) });

describe("stepEstimates: one prediction is open at a time", () => {
  it("records the estimate when the line has one: time made, tickets covered, predicted last landing", () => {
    const s = stepEstimates(EMPTY_ESTIMATES, obs());
    expect(s.open).toEqual({ madeAt: at(0), predictedAt: at(43), tickets: ["1", "2", "3"], refs: ["BOS-1", "BOS-2", "BOS-3"] });
    expect(s.settled).toEqual([]);
  });

  it("records nothing without an estimate (no usual times yet) or while a pause says no new prediction", () => {
    expect(stepEstimates(EMPTY_ESTIMATES, obs({ clearAt: null }))).toBe(EMPTY_ESTIMATES);
    expect(stepEstimates(EMPTY_ESTIMATES, obs({ covered: [] }))).toBe(EMPTY_ESTIMATES);
  });

  it("an unchanged line changes nothing (no write per sweep)", () => {
    const open = stepEstimates(EMPTY_ESTIMATES, obs());
    expect(stepEstimates(open, obs({ now: new Date(T0.getTime() + 60_000), clearAt: at(50) }))).toBe(open);
  });

  it("settles with the real landing time and the gap once the covered tickets have all landed, then opens the next", () => {
    const open = stepEstimates(EMPTY_ESTIMATES, obs());
    // Two landed at +30 and +58; the last landing, 15 minutes after the 43 predicted, is what counts.
    const next = stepEstimates(open, {
      now: new Date(T0.getTime() + 60 * 60_000),
      lineIds: ["9"],
      covered: cover("9"),
      clearAt: at(100),
      landed: [{ ticketId: "1", at: at(30) }, { ticketId: "2", at: at(58) }, { ticketId: "3", at: at(33) }],
    });
    expect(next.settled).toHaveLength(1);
    expect(next.settled[0]).toMatchObject({ how: "landed", predictedAt: at(43), actualAt: at(58), gapMin: 15, tickets: ["1", "2", "3"] });
    expect(next.open).toMatchObject({ madeAt: at(60), predictedAt: at(100), tickets: ["9"] });
  });

  it("waits while any covered ticket is still in the line, even one that is only held in review", () => {
    const open = stepEstimates(EMPTY_ESTIMATES, obs());
    const still = stepEstimates(open, obs({ now: new Date(T0.getTime() + 90 * 60_000), lineIds: ["3"], covered: [], clearAt: null, landed: [{ ticketId: "1", at: at(30) }, { ticketId: "2", at: at(40) }] }));
    expect(still).toBe(open);
  });

  it("tickets that left the line without merging settle as left: no gap, not counted", () => {
    const open = stepEstimates(EMPTY_ESTIMATES, obs());
    const next = stepEstimates(open, obs({ now: new Date(T0.getTime() + 20 * 60_000), lineIds: [], covered: [], clearAt: null }));
    expect(next.settled[0]).toMatchObject({ how: "left", actualAt: null, gapMin: null });
    expect(estimateAccuracy(next)).toEqual({ count: 0, avgGapMin: null, unreliable: null });
  });

  it("a landing from before the prediction was made does not count as its landing", () => {
    const open = stepEstimates(EMPTY_ESTIMATES, obs());
    const next = stepEstimates(open, obs({ now: new Date(T0.getTime() + 20 * 60_000), lineIds: [], covered: [], clearAt: null, landed: [{ ticketId: "1", at: at(-30) }] }));
    expect(next.settled[0]).toMatchObject({ how: "left" });
  });

  it("a prediction still open after 12 hours is closed as left, so one stuck ticket doesn't hide the line's later estimates", () => {
    const open = stepEstimates(EMPTY_ESTIMATES, obs());
    const next = stepEstimates(open, obs({ now: new Date(T0.getTime() + ESTIMATE_STALE_MS + 60_000), lineIds: ["3", "7"], covered: cover("7"), clearAt: at(900), landed: [{ ticketId: "1", at: at(30) }] }));
    expect(next.settled[0]).toMatchObject({ how: "left" });
    expect(next.open?.tickets).toEqual(["7"]);
  });
});

describe("estimateAccuracy: the last 10 against reality", () => {
  it("fewer than 3 landed predictions say nothing, however far off", () => {
    expect(estimateAccuracy(store(90, 80)).unreliable).toBeNull();
  });

  it("off by more than 15 minutes on average (early or late) is unreliable", () => {
    expect(estimateAccuracy(store(30, -20, 25))).toEqual({ count: 3, avgGapMin: 25, unreliable: { count: 3, avgGapMin: 25 } });
  });

  it("exactly 15 on average is still reliable; 16 is not", () => {
    expect(estimateAccuracy(store(15, -15, 15)).unreliable).toBeNull();
    expect(estimateAccuracy(store(16, 16, 16)).unreliable).toEqual({ count: 3, avgGapMin: 16 });
  });

  it("looks at the newest 10 only, and skips the ones that never landed", () => {
    // Newest first: 10 good ones, then older bad ones that must not count.
    const s = store(null, 2, 1, 3, 2, 1, 3, 2, 1, 3, 2, 90, 90, 90);
    expect(estimateAccuracy(s)).toMatchObject({ count: 10, unreliable: null });
  });
});

describe("estimateStatus: the CEO-readable line", () => {
  it("says what the banner does and lists the last predictions against reality", () => {
    const s = estimateStatus(store(7, -12, 30));
    expect(s.summary).toBe("Banner shows no reliable estimate: the last 3 were off by 16 min on average (the limit is 15).");
    expect(s.last[0]).toBe("made 19:05 UTC for BOS-1: predicted 19:45 UTC, landed 19:52 UTC (7 min later)");
    expect(s.last[1]).toContain("(12 min earlier)");
    expect(s.open).toBeNull();
  });

  it("names the open prediction and says plainly when nothing has landed yet", () => {
    const open = stepEstimates(EMPTY_ESTIMATES, obs());
    const s = estimateStatus(open);
    expect(s.summary).toBe("No landed estimate recorded yet.");
    expect(s.open).toBe("open: made 19:05 UTC for BOS-1, BOS-2, BOS-3, predicted 19:48 UTC");
  });

  it("a prediction that never landed is written as such, and a long list is cut", () => {
    expect(estimateRecordText(settled(null))).toContain("none of them landed");
    expect(estimateRecordText(settled(0, { refs: ["A", "B", "C", "D", "E", "F", "G"] }))).toContain("for A, B, C, D, E and 2 more:");
    expect(estimateRecordText(settled(0))).toContain("(on time)");
  });
});

describe("the banner words (mergeLineHealth + slowText)", () => {
  const waiting = Array.from({ length: 3 }, (_, i) => ({ ticketId: `w${i}`, ref: `X-${i}`, title: "t", minutes: 90, state: "waiting_for_check_capacity", label: "l", stuck: false, next: "n", actor: "system", decisionId: null }));
  const inReview = Array.from({ length: 7 }, (_, i) => ({ ticketId: `r${i}`, ref: `X-${i + 10}`, title: "t", minutes: 90, state: "needs_review", label: "l", stuck: false, next: "n", actor: "agent", decisionId: null }));
  const view = { running: [], waiting: [...waiting, ...inReview], recent: [{ ticketId: "z", ref: "X-99", title: "t", result: "merged" as const, detail: "", at: at(-5) }], slots: 3 } as never;
  const clock = (iso: string) => iso.slice(11, 16);
  const clearAt = T0.getTime() + 43 * 60_000;

  it("the 3 Dec case: says the time covers the tickets Boss Man merges and the other 7 have no time yet", () => {
    const line = mergeLineHealth(view, { now: T0, clearAt, covered: 3 });
    expect(line).toMatchObject({ state: "over_capacity", waiting: 3, inQueue: 10, covered: 3, etaAt: at(43) });
    expect(slowText(line as never, clock)).toBe("Merging, but slowly: 3 for Boss Man to merge (10 in the merge queue; the rest are merging now or with an agent or you), the last one Boss Man is checking or merging expected by about 19:48; the other 7 are still in review or with an agent or you, so no time for those yet, last landed 19:00.");
  });

  it("when the time covers the whole line the old short wording stays", () => {
    const line = mergeLineHealth({ ...(view as object), waiting } as never, { now: T0, clearAt, covered: 3 });
    expect(slowText(line as never, clock)).toContain("3 for Boss Man to merge, the last one expected by about 19:48, last landed");
  });

  it("the last 10 off by more than 15 minutes: no time at all, and it says why", () => {
    const line = mergeLineHealth(view, { now: T0, clearAt, covered: 3, estimateUnreliable: { count: 10, avgGapMin: 23 } });
    expect(line).toMatchObject({ state: "over_capacity", etaMinutes: null, etaAt: null, unreliable: { count: 10, avgGapMin: 23 } });
    const text = slowText(line as never, clock);
    expect(text).toContain(", no reliable estimate yet (the last 10 were off by 23 min on average)");
    expect(text).not.toMatch(/\d\d:\d\d.*\d\d:\d\d/);
    expect(text).not.toContain("expected by");
  });

  it("the banner still appears on the real estimate when the time is withheld", () => {
    expect(mergeLineHealth(view, { now: T0, clearAt, covered: 3, estimateUnreliable: { count: 3, avgGapMin: 40 } }).state).toBe("over_capacity");
  });
});

describe("the merge-jam sweep records every estimate against the real landing", () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => void (await close?.()));

  it("stores the estimate on one pass and settles it on a later one, in the company's own row", async () => {
    const { db, close: c } = await openPglite();
    close = c;
    const [co] = await db.insert(companies).values({ name: "Co", ticketPrefix: "X" } as never).returning({ id: companies.id });
    const estimates = mergeEstimateService(db);
    let now = T0.getTime();
    let view: Record<string, unknown> = {
      running: [],
      waiting: [{ ticketId: "1" }, { ticketId: "2" }],
      recent: [],
      clearAt: at(30),
      clearTickets: cover("1", "2"),
      line: { state: "over_capacity" },
    };
    const sweep = mergeJamService(db, {
      view: async () => view as never,
      notify: async () => null,
      observeEstimate: (companyId, o) => estimates.observe(companyId, o),
      now: () => new Date(now),
    });
    await sweep.run();
    expect((await estimates.read(co!.id)).open).toMatchObject({ predictedAt: at(30), tickets: ["1", "2"] });

    now = T0.getTime() + 45 * 60_000;
    view = { ...view, waiting: [], recent: [{ ticketId: "1", result: "merged", at: at(35) }, { ticketId: "2", result: "merged", at: at(41) }], clearAt: null, clearTickets: [] };
    await sweep.run();
    const after = await estimates.read(co!.id);
    expect(after.open).toBeNull();
    expect(after.settled[0]).toMatchObject({ how: "landed", predictedAt: at(30), actualAt: at(41), gapMin: 11 });
  });

  it("no new prediction is opened while new checks are paused, and a failing write does not stop the sweep", async () => {
    const { db, close: c } = await openPglite();
    close = c;
    await db.insert(companies).values({ name: "Co", ticketPrefix: "X" } as never);
    const estimates = mergeEstimateService(db);
    const sweep = mergeJamService(db, {
      view: async () => ({ running: [], waiting: [], recent: [], clearAt: at(30), clearTickets: cover("1"), line: { state: "paused", reason: "a server update", since: at(-5), until: at(100), inUse: 0, slots: 3 } }) as never,
      notify: async () => null,
      observeEstimate: async () => {
        throw new Error("write failed");
      },
      now: () => T0,
    });
    await expect(sweep.run()).resolves.toEqual({ alerted: 0, reminded: 0, cleared: 0 });
    const observed: EstimateObservation[] = [];
    const sweep2 = mergeJamService(db, {
      view: async () => ({ running: [], waiting: [], recent: [], clearAt: at(30), clearTickets: cover("1"), line: { state: "paused", reason: "a server update", since: at(-5), until: at(100), inUse: 0, slots: 3 } }) as never,
      notify: async () => null,
      observeEstimate: async (_c, o) => void observed.push(o),
      now: () => T0,
    });
    await sweep2.run();
    expect(observed[0]!.clearAt).toBeNull();
    expect(await estimates.read((await db.select({ id: companies.id }).from(companies))[0]!.id)).toEqual(EMPTY_ESTIMATES);
  });
});
