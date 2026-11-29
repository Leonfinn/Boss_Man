// BOS-3056 (row 88 of the untested-helpers list): direct tests for stepSeconds in git-hosts.ts, which turns
// a GitHub step's started_at/completed_at into the seconds it ran (or null when the timestamps can't give one).
import { describe, expect, it } from "vitest";
import { stepSeconds } from "../src/services/git-hosts.js";

describe("stepSeconds", () => {
  it("gives the whole seconds between two ISO timestamps", () => {
    expect(stepSeconds("2026-11-29T09:00:00Z", "2026-11-29T09:00:05Z")).toBe(5);
    expect(stepSeconds("2026-11-29T09:00:00Z", "2026-11-29T10:01:30Z")).toBe(3690);
  });

  it("gives 0 for two equal timestamps", () => {
    expect(stepSeconds("2026-11-29T09:00:00Z", "2026-11-29T09:00:00Z")).toBe(0);
  });

  it("keeps the fraction of a sub-second gap", () => {
    expect(stepSeconds("2026-11-29T09:00:00.000Z", "2026-11-29T09:00:00.250Z")).toBe(0.25);
    expect(stepSeconds("2026-11-29T09:00:00Z", "2026-11-29T09:00:01.500Z")).toBe(1.5);
  });

  it("gives null when either timestamp is missing or not a string", () => {
    expect(stepSeconds(undefined, "2026-11-29T09:00:05Z")).toBeNull();
    expect(stepSeconds("2026-11-29T09:00:00Z", undefined)).toBeNull();
    expect(stepSeconds(null, null)).toBeNull();
    expect(stepSeconds(123, "2026-11-29T09:00:05Z")).toBeNull();
    expect(stepSeconds("2026-11-29T09:00:00Z", 5)).toBeNull();
    expect(stepSeconds({}, [])).toBeNull();
  });

  it("gives null when either timestamp can't be parsed", () => {
    expect(stepSeconds("not a date", "2026-11-29T09:00:05Z")).toBeNull();
    expect(stepSeconds("2026-11-29T09:00:00Z", "not a date")).toBeNull();
    expect(stepSeconds("", "")).toBeNull();
  });

  it("gives null when the end is before the start", () => {
    expect(stepSeconds("2026-11-29T09:00:05Z", "2026-11-29T09:00:00Z")).toBeNull();
    expect(stepSeconds("2026-11-29T09:00:00Z", "2026-11-29T08:59:59.999Z")).toBeNull();
  });
});
