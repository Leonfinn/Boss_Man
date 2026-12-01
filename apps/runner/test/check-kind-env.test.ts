// BOS-3174 (row 113 of engineering/untested-pure-helpers-current-list-from-24-nov): direct tests for kindEnv.
// kindEnv maps a check job's kind to the job's environment: only a pre_review job gets BOSSMAN_PRE_REVIEW_CHECK=1, so
// check-quick's broad() skips the broad related-test list; a merge job, or a server that sends no kind at all, gets
// nothing and stays strict (BOS-2977). No I/O, so these are exact-object checks.
// Test file only: no source change.
import { describe, expect, it } from "vitest";
import { kindEnv } from "../src/check-jobs.js";

describe("kindEnv (BOS-2977)", () => {
  it("marks a pre_review job, and nothing else", () => {
    expect(kindEnv("pre_review")).toEqual({ BOSSMAN_PRE_REVIEW_CHECK: "1" });
  });

  it("gives a merge job no variables", () => {
    expect(kindEnv("merge")).toEqual({});
  });

  it("gives a server that sends no kind no variables", () => {
    expect(kindEnv(undefined)).toEqual({});
  });

  it("matches only the exact kind, so anything else (case, spaces, non-strings) gets nothing", () => {
    expect(kindEnv("PRE_REVIEW")).toEqual({});
    expect(kindEnv(" pre_review")).toEqual({});
    expect(kindEnv("pre_review ")).toEqual({});
    expect(kindEnv("")).toEqual({});
    expect(kindEnv(null)).toEqual({});
    expect(kindEnv(1)).toEqual({});
    expect(kindEnv({ kind: "pre_review" })).toEqual({});
  });
});
