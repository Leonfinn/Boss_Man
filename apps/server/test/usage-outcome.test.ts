// BOS-3407 (row 177 of the untested-helpers list): direct tests for the two exports the alert ladder
// uses to settle a card without a CEO run. GOT_IT is the plain "Got it" answer a fault card offers, and
// USAGE_OR_AUTH_OUTCOME is the run-end test that says the account, not the work, stopped a run (DR-015 A).
// The ladder itself reads the database; these are the strings themselves, so the test stays pure.
import { describe, expect, it } from "vitest";
import { GOT_IT, USAGE_OR_AUTH_OUTCOME } from "../src/services/alert-ladder.js";
import { NOT_A_FAULT } from "../src/services/alert-kinds.js";

describe("GOT_IT (row 177)", () => {
  it("is the plain 'Got it' answer the ladder offers and recommends", () => {
    expect(GOT_IT).toBe("Got it");
  });

  it("is a non-empty answer, so the ladder can match it exactly", () => {
    expect(GOT_IT.length).toBeGreaterThan(0);
    expect(GOT_IT).toBe(GOT_IT.trim());
  });

  it("is not the false-alarm answer, so the two cannot be confused", () => {
    expect(GOT_IT).not.toBe(NOT_A_FAULT);
  });
});

describe("USAGE_OR_AUTH_OUTCOME (row 177)", () => {
  // Run endings taken from the shapes the regex is written for: an agent run that ended on the
  // account (a usage window, a login/credential problem, identity verification), prefixed "error:".
  const USAGE = [
    "error: usage limit reached",
    "error: 400 weekly limit reached",
    "error: Max plan: 5-hour limit reached",
    "error: five-hour limit reached",
    "error: rate limit exceeded",
    "error: rate limited",
    "error: quota exceeded",
    "error: limit reached",
  ];
  const AUTH = [
    "error: authentication failed",
    "error: unauthorized",
    "error: unauthorised",
    "error: 403 forbidden",
    "error: 400 Identity verification is required",
    "error: invalid api key",
    "error: credit balance is too low",
  ];

  it("matches a run end that says a usage limit stopped it", () => {
    for (const outcome of USAGE) expect(USAGE_OR_AUTH_OUTCOME.test(outcome), outcome).toBe(true);
  });

  it("matches a run end that says the login, credentials or identity did", () => {
    for (const outcome of AUTH) expect(USAGE_OR_AUTH_OUTCOME.test(outcome), outcome).toBe(true);
  });

  it("matches whatever the casing of the run end", () => {
    expect(USAGE_OR_AUTH_OUTCOME.test("ERROR: USAGE LIMIT")).toBe(true);
    expect(USAGE_OR_AUTH_OUTCOME.test("Error: Rate Limit")).toBe(true);
    expect(USAGE_OR_AUTH_OUTCOME.test("error: UNAUTHORISED")).toBe(true);
  });

  it("does not match a run end that is not an account error", () => {
    const others = [
      "end_turn",
      "interrupted",
      "error: timeout after 30s",
      "error: tests failed",
      "error: file not found",
      "error: permission denied",
    ];
    for (const outcome of others) expect(USAGE_OR_AUTH_OUTCOME.test(outcome), outcome).toBe(false);
  });

  it("only looks at a run end that starts with 'error:', the shape it was written for", () => {
    // The same words without the "error:" prefix are not the run end this test is for.
    expect(USAGE_OR_AUTH_OUTCOME.test("You've hit your weekly limit")).toBe(false);
    expect(USAGE_OR_AUTH_OUTCOME.test("usage limit reached")).toBe(false);
    expect(USAGE_OR_AUTH_OUTCOME.test("error:")).toBe(false);
  });

  it("is stateless, so repeated .test() calls don't change the answer", () => {
    // A /g or /y flag would carry lastIndex between the ladder's calls.
    expect(USAGE_OR_AUTH_OUTCOME.global).toBe(false);
    expect(USAGE_OR_AUTH_OUTCOME.sticky).toBe(false);
    const outcome = "error: usage limit reached";
    expect(USAGE_OR_AUTH_OUTCOME.test(outcome)).toBe(true);
    expect(USAGE_OR_AUTH_OUTCOME.test(outcome)).toBe(true);
  });
});
