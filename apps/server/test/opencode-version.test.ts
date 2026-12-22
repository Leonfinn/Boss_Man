import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { majorAt, MAX_TRANSITIONS, opencodeMajor, opencodeStoreTransitions, opencodeTransitions, recordOpencodeMajor, recordOpencodeStore, storeCountedAt, type OpencodeTransition } from "../src/services/opencode-version.js";
import { settings } from "../src/db/schema.js";
import { makeApp, type TestApp } from "./helpers.js";

let t: TestApp;
beforeEach(async () => {
  t = await makeApp();
});
afterEach(async () => {
  await t.close();
});

describe("OpenCode major from a version string (BOS-3540)", () => {
  it("reads the leading major, with or without a v", () => {
    expect(opencodeMajor("2.4.4")).toBe(2);
    expect(opencodeMajor("v1.19.3")).toBe(1);
    expect(opencodeMajor("1.19")).toBe(1);
  });
  it("is 0 (not known) when the string names no version", () => {
    expect(opencodeMajor(undefined)).toBe(0);
    expect(opencodeMajor(null)).toBe(0);
    expect(opencodeMajor("")).toBe(0);
    expect(opencodeMajor("unknown")).toBe(0);
  });
});

describe("majorAt: the version in force at a run's start (BOS-3540)", () => {
  const at = (iso: string): OpencodeTransition => ({ major: 0, at: iso });
  const history: OpencodeTransition[] = [
    { ...at("2026-11-01T00:00:00Z"), major: 1 },
    { ...at("2026-12-03T00:00:00Z"), major: 2 },
  ];
  it("before the first step, is not known (0), never a guess of complete", () => {
    expect(majorAt(history, new Date("2026-10-01T00:00:00Z"))).toBe(0);
  });
  it("between steps, reads the step in force", () => {
    expect(majorAt(history, new Date("2026-12-02T00:00:00Z"))).toBe(1);
    expect(majorAt(history, new Date("2026-12-04T00:00:00Z"))).toBe(2);
  });
  it("an empty history is not known (0), so the run reads low", () => {
    expect(majorAt([], new Date("2026-12-02T00:00:00Z"))).toBe(0);
  });
  it("a run before a known 2.x step is not made complete by it (not known, 0)", () => {
    const onlyTwo: OpencodeTransition[] = [{ major: 2, at: "2026-12-03T00:00:00Z" }];
    expect(majorAt(onlyTwo, new Date("2026-11-01T00:00:00Z"))).toBe(0);
  });
});

describe("recording a runner's OpenCode history (BOS-3540)", () => {
  it("appends a step only when the major changes, and skips an unknown (0)", async () => {
    await recordOpencodeMajor(t.db, "r1", 1, new Date("2026-11-01T00:00:00Z"));
    await recordOpencodeMajor(t.db, "r1", 1, new Date("2026-11-02T00:00:00Z")); // same major: no new step
    await recordOpencodeMajor(t.db, "r1", 0, new Date("2026-11-03T00:00:00Z")); // not known: skipped, cannot poison
    await recordOpencodeMajor(t.db, "r1", 2, new Date("2026-12-03T00:00:00Z"));
    const history = await opencodeTransitions(t.db, "r1");
    expect(history.map((h) => h.major)).toEqual([1, 2]);
    expect(history[0]!.at).toBe("2026-11-01T00:00:00.000Z");
  });

  it("keeps at most MAX_TRANSITIONS steps, dropping the oldest", async () => {
    for (let i = 1; i <= MAX_TRANSITIONS + 5; i++) await recordOpencodeMajor(t.db, "r2", i % 2 === 0 ? 2 : 1, new Date(2026, 0, i));
    const history = await opencodeTransitions(t.db, "r2");
    expect(history.length).toBe(MAX_TRANSITIONS);
  });
});

describe("recording a runner's OpenCode store count (BOS-4508)", () => {
  it("before any transition a runner is not counting from the store, and an old runner writes no row", async () => {
    expect(storeCountedAt([], new Date("2026-12-01T00:00:00Z"))).toBe(false);
    await recordOpencodeStore(t.db, "r1", false, new Date("2026-11-01T00:00:00Z"));
    expect(await opencodeStoreTransitions(t.db, "r1")).toEqual([]);
  });

  it("records when a runner starts counting from the store and when a rollback stops it", async () => {
    await recordOpencodeStore(t.db, "r1", true, new Date("2026-12-03T00:00:00Z"));
    await recordOpencodeStore(t.db, "r1", true, new Date("2026-12-04T00:00:00Z")); // same value: no new step
    await recordOpencodeStore(t.db, "r1", false, new Date("2026-12-05T00:00:00Z"));
    const history = await opencodeStoreTransitions(t.db, "r1");
    expect(history).toEqual([
      { store: true, at: "2026-12-03T00:00:00.000Z" },
      { store: false, at: "2026-12-05T00:00:00.000Z" },
    ]);
    expect(storeCountedAt(history, new Date("2026-12-02T23:00:00Z"))).toBe(false);
    expect(storeCountedAt(history, new Date("2026-12-03T00:00:00Z"))).toBe(true);
    expect(storeCountedAt(history, new Date("2026-12-05T00:00:00Z"))).toBe(false);
  });

  it("keeps at most MAX_TRANSITIONS steps", async () => {
    for (let i = 1; i <= MAX_TRANSITIONS + 5; i++) await recordOpencodeStore(t.db, "r2", i % 2 === 0, new Date(2026, 0, i));
    expect((await opencodeStoreTransitions(t.db, "r2")).length).toBe(MAX_TRANSITIONS);
  });

  it("ignores a malformed stored step", async () => {
    await t.db.insert(settings).values({ key: "opencode-store-log:r3", value: [{ store: true, at: "2026-12-03T00:00:00Z" }, { store: "yes", at: "2026-12-04T00:00:00Z" }] } as never);
    expect(await opencodeStoreTransitions(t.db, "r3")).toEqual([{ store: true, at: "2026-12-03T00:00:00Z" }]);
  });
});
