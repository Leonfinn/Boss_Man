import { describe, expect, it } from "vitest";
import { actVerdict, createActCap } from "../src/services/act.js";

// BOS-339: the act level settles a routine CEO-tier band-B card itself, but never a hard gate, never the
// owner's, never where the model is needed and did not allow, and never past the hourly cap.

// Band B: a relative delete of build output, the rules judge allows it.
const BAND_B = { title: "Clean up", summary: "Runs a command.", command: "rm -rf dist && echo done" };
// Band A: prints environment values (secret) and a dangerous push.
const BAND_A_SECRET = { title: "Clean up", summary: "Runs a command.", command: "rm -rf dist && env" };
const BAND_A_PUSH = { title: "Push", summary: "Runs a command.", command: "git push origin HEAD:main" };

const base = { tier: "ceo", judgeVerdict: "allow" as const, second: { state: "allow" as const }, fenced: false };

describe("actVerdict (BOS-339)", () => {
  it("acts on a band-B CEO-tier card when both judges allow on an unfenced run", () => {
    expect(actVerdict({ ...base, explain: BAND_B })).toMatchObject({ act: true });
  });
  it("acts on a fenced run with the rules judge alone", () => {
    expect(actVerdict({ ...base, explain: BAND_B, fenced: true, second: undefined })).toMatchObject({ act: true });
  });
  it("never acts on band A (a secret, a push to main)", () => {
    expect(actVerdict({ ...base, explain: BAND_A_SECRET })).toMatchObject({ act: false });
    expect(actVerdict({ ...base, explain: BAND_A_PUSH })).toMatchObject({ act: false });
  });
  it("never acts when the card has no explanation (band unknown)", () => {
    expect(actVerdict({ ...base, explain: undefined })).toMatchObject({ act: false });
  });
  it("never acts on the owner's tier, or anywhere past the CEO on the ladder", () => {
    expect(actVerdict({ ...base, explain: BAND_B, tier: "owner" })).toMatchObject({ act: false });
    expect(actVerdict({ ...base, explain: BAND_B, ladderRung: "owner" })).toMatchObject({ act: false });
    expect(actVerdict({ ...base, explain: BAND_B, ladderRung: "scrum_master" })).toMatchObject({ act: false });
  });
  it("never acts on a card with no shell command (a tool-server tool whose arguments no judge saw)", () => {
    const tool = { title: "scrapling make_request", summary: "Runs mcp__scrapling__make_request." };
    expect(actVerdict({ ...base, explain: tool, fenced: true, second: undefined })).toMatchObject({ act: false });
    expect(actVerdict({ ...base, explain: { ...tool, command: "  " }, fenced: true, second: undefined })).toMatchObject({ act: false });
  });
  it("never acts when the rules judge did not allow", () => {
    expect(actVerdict({ ...base, explain: BAND_B, judgeVerdict: "deny" })).toMatchObject({ act: false });
  });
  it("on an unfenced run it needs the model on and allowing: off, deny, failed or pending all mean advise", () => {
    expect(actVerdict({ ...base, explain: BAND_B, second: undefined })).toMatchObject({ act: false });
    expect(actVerdict({ ...base, explain: BAND_B, second: { state: "deny", reason: "x" } })).toMatchObject({ act: false });
    expect(actVerdict({ ...base, explain: BAND_B, second: { state: "failed", reason: "x" } })).toMatchObject({ act: false });
    expect(actVerdict({ ...base, explain: BAND_B, second: { state: "pending" } })).toMatchObject({ act: false });
  });
});

describe("createActCap (BOS-339)", () => {
  it("allows up to the cap per company per rolling hour, then refuses", () => {
    let t = 0;
    const cap = createActCap({ perHour: 2, now: () => new Date(t) });
    expect(cap.take("a")).toBe(true);
    expect(cap.take("a")).toBe(true);
    expect(cap.take("a")).toBe(false);
    // Another company has its own budget.
    expect(cap.take("b")).toBe(true);
    // An hour later, room again.
    t += 60 * 60 * 1000;
    expect(cap.take("a")).toBe(true);
  });
  it("gives a slot back with refund, so a failed answer does not use up the hour", () => {
    const cap = createActCap({ perHour: 1, now: () => new Date(0) });
    expect(cap.take("a")).toBe(true);
    cap.refund("a");
    expect(cap.take("a")).toBe(true);
    expect(cap.take("a")).toBe(false);
  });
});
