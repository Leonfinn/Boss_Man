import { describe, expect, it } from "vitest";
import { cancelWrapLine, pastWaitKindLabel, pastWaitLine, pastWaitReason, swapTryLine, type PastWait } from "../src/pages/settings/System";

const base: PastWait = { id: "a", startedAt: "2026-11-23T20:26:00Z", kind: "update", reason: "runner update", endedAt: null, endOk: null, endTitle: null, swapTries: [], events: [] };

describe("pastWaitLine (BOS-2408, BOS-3437)", () => {
  it("says a hold with no end is still waiting", () => {
    expect(pastWaitLine(base)).toBe("still waiting");
  });
  it("counts failed switch attempts and notes in plain words", () => {
    const w: PastWait = { ...base, endedAt: "2026-11-23T20:48:00Z", endTitle: "Runners updated", swapTries: [{ slug: "x", n: 1, at: "t", outcome: "failed" }, { slug: "x", n: 2, at: "t", outcome: "recreated" }], events: [{ at: "t", text: "e" }] };
    expect(pastWaitLine(w)).toBe("Runners updated, 1 attempt to switch a runner failed, 1 note");
  });
  it("pluralises, and never says swap try or moment", () => {
    const w: PastWait = { ...base, endedAt: "t", endTitle: null, swapTries: [{ slug: "x", n: 1, at: "t", outcome: "failed" }, { slug: "x", n: 2, at: "t", outcome: "failed" }], events: [{ at: "t", text: "a" }, { at: "t", text: "b" }] };
    expect(pastWaitLine(w)).toBe("finished, 2 attempts to switch a runner failed, 2 notes");
    expect(pastWaitLine(w)).not.toMatch(/swap try|moment/);
  });
});

describe("pastWaitKindLabel (BOS-3437)", () => {
  it("names each kind of hold in words, with no raw kind in brackets", () => {
    expect(pastWaitKindLabel("update")).toBe("Runner update");
    expect(pastWaitKindLabel("settings")).toBe("Setting change");
    expect(pastWaitKindLabel("wrapup")).toBe("Wrap-up");
    expect(pastWaitKindLabel("building")).toBe("Runner image build");
    expect(pastWaitKindLabel("server")).toBe("Server update");
    expect(pastWaitKindLabel("something-new")).toBe("Update");
  });
});

describe("pastWaitReason (BOS-4330)", () => {
  it("says who started a server update and why Boss Man applied a setting, and nothing where the label already says it", () => {
    expect(pastWaitReason({ ...base, kind: "server", reason: "server update to 996d01a4, started by the owner (alex) with Deploy on the update card for 996d01a4" })).toBe("Server update to 996d01a4, started by the owner (alex) with Deploy on the update card for 996d01a4");
    expect(pastWaitReason({ ...base, kind: "settings", reason: "runner settings applied by Boss Man: x" })).toBe("Runner settings applied by Boss Man: x");
    expect(pastWaitReason({ ...base, kind: "settings", reason: "setting change" })).toBeNull();
    expect(pastWaitReason(base)).toBeNull();
  });
  it("a server hold with no end is still on (it may be live, in its trial)", () => {
    expect(pastWaitLine({ ...base, kind: "server" })).toBe("still on");
  });
});

describe("swapTryLine (BOS-3437)", () => {
  it("says which runner, which attempt and how it went", () => {
    expect(swapTryLine({ slug: "acme", n: 1, outcome: "recreated" })).toBe("Switching acme's runner, attempt 1: worked");
    expect(swapTryLine({ slug: "acme", n: 2, outcome: "failed", error: "no space left" })).toBe("Switching acme's runner, attempt 2: failed (no space left)");
  });
});

describe("cancelWrapLine (BOS-3437)", () => {
  it("with an update waiting, says who carries on and what the update does next", () => {
    const s = cancelWrapLine(true);
    expect(s).toMatch(/not asked again/);
    expect(s).toMatch(/runner update is still waiting/);
    expect(s).toMatch(/New runs start again after it/);
    expect(s).not.toMatch(/already told/);
  });
  it("with no update, says new runs start again", () => {
    const s = cancelWrapLine(false);
    expect(s).toMatch(/New runs start again/);
    expect(s).not.toMatch(/update/);
  });
});
