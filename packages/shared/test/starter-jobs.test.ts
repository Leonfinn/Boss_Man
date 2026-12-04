// BOS-3471 row 187: pins the starter regular jobs Boss Man creates when a company hires the role
// that does them (BOS-3264), so a job added, renamed or given the wrong schedule fails here.
import { describe, expect, it } from "vitest";
import { STARTER_JOBS, starterJob, type StarterJob } from "../src/starter-jobs.js";

describe("STARTER_JOBS: the fixed starter jobs (BOS-3264)", () => {
  it("lists the four jobs in order with their stable keys", () => {
    expect(STARTER_JOBS.map((job) => job.key)).toEqual([
      "feature-review",
      "milestone-review",
      "spend-check",
      "cock-ups-review",
    ]);
  });

  it("gives every job a unique key, so one is never created twice", () => {
    const keys = STARTER_JOBS.map((job) => job.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("gives every job a title and a body that hands the ticket back", () => {
    for (const job of STARTER_JOBS) {
      expect(job.title.trim(), `job "${job.key}" title`).not.toBe("");
      expect(job.body.trim(), `job "${job.key}" body`).not.toBe("");
      expect(job.body, `job "${job.key}" body`).toContain("Move this ticket to Done.");
      expect(job.body, `job "${job.key}" body`).toContain("Boss Man reopens this ticket by itself");
    }
  });

  it("pins who does each job", () => {
    const ownerOf = Object.fromEntries(STARTER_JOBS.map((job) => [job.key, job.owner]));
    expect(ownerOf).toEqual({
      "feature-review": "product-manager",
      "milestone-review": "product-manager",
      "spend-check": "ceo",
      "cock-ups-review": "senior-dev-or-ceo",
    });
  });

  it("pins each job's schedule", () => {
    expect(starterJob("feature-review").schedule).toEqual({ kind: "hours", every: 48 });
    expect(starterJob("milestone-review").schedule).toEqual({ kind: "hours", every: 72 });
    expect(starterJob("spend-check").schedule).toEqual({ kind: "monthly", day: 1, time: "09:00" });
    expect(starterJob("cock-ups-review").schedule).toEqual({ kind: "weekly", weekday: 1, time: "09:00" });
  });

  it("keeps a log only for the jobs that write one", () => {
    const withLog = STARTER_JOBS.filter((job) => job.log !== null).map((job) => job.key);
    expect(withLog).toEqual(["feature-review", "cock-ups-review"]);
    for (const job of STARTER_JOBS) {
      if (job.log === null) continue;
      expect(job.log.title.trim(), `job "${job.key}" log title`).not.toBe("");
      expect(job.log.folder.trim(), `job "${job.key}" log folder`).not.toBe("");
      expect(job.log.intro, `job "${job.key}" log intro`).toContain("## Log");
      expect(job.body, `job "${job.key}" body names its log`).toContain("{log}");
    }
  });
});

describe("starterJob: looks a job up by its stable key", () => {
  it("returns each job listed by STARTER_JOBS", () => {
    for (const job of STARTER_JOBS) {
      expect(starterJob(job.key)).toBe(job);
    }
  });

  it("returns undefined for a key it does not know", () => {
    const unknown = "not-a-job" as StarterJob["key"];
    expect(starterJob(unknown)).toBeUndefined();
  });
});
