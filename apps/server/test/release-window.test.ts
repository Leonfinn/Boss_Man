// BOS-3211 (RCA-012 G4): the release window. Since BOS-3203 a Release can only tag a commit whose workflow files match main's,
// so a workflow-file merge between the Release Manager's "Docs checked up to" record and the Release run spoils that record.
// Here: the window's steps (opens on a new record, closes when a Release run that started after it ends, success or failure,
// or at the time limit; a run still going keeps it open), the service reading main through a fake git host, and the merge
// gate end to end: an approved workflow-file change waits in "Passed, held: release window" with its approvals kept and
// merges by itself once the window closes, while a change to other files merges as normal. A fake runner prepares one tree
// and merges it on finish; the test plays the check queue by hand.
import { randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";

vi.hoisted(() => {
  process.env.BOSSMAN_CHECK_JOB_POLL_MS = "200";
});
import type { RunnerCommand, WorkspaceDiff } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { signedInOwner } from "./helpers/owner-session.js";
import { sharedDatabase } from "./helpers/shared-server.js";
import { activity, checkJobs, projects, reviewHolds, reviewRequests, settings, tickets } from "../src/db/schema.js";
import { mergeHolds } from "../src/services/review-holds.js";
import { RELEASE_WINDOW_LIMIT_MS, changelogVersionOf, diffChangesDocsRecord, docsRecordOf, readWindowState, releaseWindowKey, releaseWindowService, runReleased, runTaggedImages, stepWindow, touchesWorkflows, type ReleaseWindowState } from "../src/services/release-window.js";
import { GitHostError, type WorkflowJob, type WorkflowRun } from "../src/services/git-hosts.js";
import { exportRow } from "../src/mcp-merge-line.js";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const changelog = (sha: string | null) => `# What's new\n\n${sha ? `<!-- Docs checked up to ${sha} -->\n\n` : ""}## 1 December 2026\n\n- A line.\n`;
const T0 = new Date("2026-12-01T10:00:00.000Z");
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);
const run = (id: number, createdMin: number, status: "completed" | "in_progress", conclusion: string | null = status === "completed" ? "success" : null, updatedMin = createdMin + 5): WorkflowRun => ({
  id,
  attempt: 1,
  name: "Release",
  event: "workflow_dispatch",
  status,
  conclusion,
  headSha: SHA_B,
  headMessage: "",
  path: ".github/workflows/release.yml",
  url: `https://github.example.com/runs/${id}`,
  createdAt: at(createdMin).toISOString(),
  updatedAt: at(updatedMin).toISOString(),
});

describe("the record line and the files it holds (pure)", () => {
  it("reads exactly one record line, as release-docs-gate.sh does", () => {
    expect(docsRecordOf(changelog(SHA_A))).toBe(SHA_A);
    expect(docsRecordOf(changelog(null))).toBeNull();
    expect(docsRecordOf(`${changelog(SHA_A)}\n<!-- Docs checked up to ${SHA_B} -->\n`)).toBeNull();
    expect(docsRecordOf(null)).toBeNull();
    // Not the line: indented, or the comment unclosed.
    expect(docsRecordOf(`  <!-- Docs checked up to ${SHA_A} -->`)).toBeNull();
  });

  it("holds only workflow-file changes (unknown files count as one)", () => {
    expect(touchesWorkflows([".github/workflows/ci.yml", "src/a.ts"])).toBe(true);
    expect(touchesWorkflows(["src/a.ts", ".github/dependabot.yml", "CHANGELOG.md"])).toBe(false);
    expect(touchesWorkflows(null)).toBe(true);
  });

  it("reads the newest In image version from CHANGELOG.md (outside HTML comments)", () => {
    const md = `# What's new\n\n<!-- example: **In image 0.0.0-example** -->\n\n<!-- Docs checked up to ${SHA_B} -->\n\n## 10 December 2026\n\n**Not in an image yet:** comes next.\n\n## 8 December 2026\n\n**In image 0.1.0-beta.5**\n\n- A line.\n`;
    expect(changelogVersionOf(md)).toBe("0.1.0-beta.5");
    expect(changelogVersionOf(changelog(SHA_A))).toBeNull();
  });

  it("detects changes to the Docs checked up to line only in CHANGELOG.md", () => {
    const recordDiff = [
      "diff --git a/CHANGELOG.md b/CHANGELOG.md",
      "--- a/CHANGELOG.md",
      "+++ b/CHANGELOG.md",
      `@@ -1,3 +1,3 @@`,
      `-<!-- Docs checked up to ${SHA_A} -->`,
      `+<!-- Docs checked up to ${SHA_B} -->`,
    ].join("\n");
    expect(diffChangesDocsRecord(recordDiff, ["CHANGELOG.md"])).toBe(true);
    const plainEntryDiff = [
      "diff --git a/CHANGELOG.md b/CHANGELOG.md",
      "--- a/CHANGELOG.md",
      "+++ b/CHANGELOG.md",
      "@@ -10,2 +10,3 @@",
      ` <!-- Docs checked up to ${SHA_A} -->`,
      "+- Plain What's new bullet.",
    ].join("\n");
    expect(diffChangesDocsRecord(plainEntryDiff, ["CHANGELOG.md"])).toBe(false);
    const testFileDiff = [
      "diff --git a/apps/server/test/example.test.ts b/apps/server/test/example.test.ts",
      `+<!-- Docs checked up to ${SHA_B} -->`,
    ].join("\n");
    expect(diffChangesDocsRecord(testFileDiff, ["apps/server/test/example.test.ts"])).toBe(false);
    // Truncated before CHANGELOG.md: fail closed.
    expect(diffChangesDocsRecord(testFileDiff, ["apps/server/test/example.test.ts", "CHANGELOG.md"], true)).toBe(true);
  });

  it("tells whether a failed Release run got past the version-tagging step", () => {
    const taggedThenFailedSigning: WorkflowJob[] = [
      { id: 1, name: "resolve", status: "completed", conclusion: "success", url: "", steps: [{ number: 1, name: "Docs gate", status: "completed", conclusion: "success" }] },
      {
        id: 2,
        name: "release",
        status: "completed",
        conclusion: "failure",
        url: "",
        steps: [
          { number: 1, name: "The workflow files still match main's (checked again after the add-ons build, before any version tag)", status: "completed", conclusion: "success" },
          { number: 2, name: "Add the version and beta tags (the same digests, nothing is rebuilt)", status: "completed", conclusion: "success" },
          { number: 3, name: "Write release.json from what the registries now hold, and sign it", status: "completed", conclusion: "failure" },
        ],
      },
    ];
    const refusedAtDocsGate: WorkflowJob[] = [
      { id: 1, name: "resolve", status: "completed", conclusion: "failure", url: "", steps: [{ number: 1, name: "Docs gate", status: "completed", conclusion: "failure" }] },
    ];
    const refusedBeforeTagging: WorkflowJob[] = [
      {
        id: 2,
        name: "release",
        status: "completed",
        conclusion: "failure",
        url: "",
        steps: [
          { number: 1, name: "The workflow files still match main's (checked again after the add-ons build, before any version tag)", status: "completed", conclusion: "failure" },
          { number: 2, name: "Add the version and beta tags (the same digests, nothing is rebuilt)", status: "completed", conclusion: "skipped" },
        ],
      },
    ];
    expect(runTaggedImages(taggedThenFailedSigning)).toBe(true);
    expect(runTaggedImages(refusedAtDocsGate)).toBe(false);
    expect(runTaggedImages(refusedBeforeTagging)).toBe(false);
    expect(runTaggedImages(null)).toBeNull();
  });

  it("tells whether a green Release run really ran its release job or skipped it", () => {
    const ran: WorkflowJob[] = [{ id: 1, name: "resolve", status: "completed", conclusion: "success", url: "", steps: [] }, { id: 2, name: "release", status: "completed", conclusion: "success", url: "", steps: [] }];
    const skipped: WorkflowJob[] = [{ id: 1, name: "resolve", status: "completed", conclusion: "success", url: "", steps: [] }, { id: 2, name: "release", status: "completed", conclusion: "skipped", url: "", steps: [] }];
    expect(runReleased(ran)).toBe(true);
    expect(runReleased(skipped)).toBe(false);
    expect(runReleased([])).toBe(false);
    expect(runReleased(null)).toBeNull();
  });
});

describe("the window's steps (pure)", () => {
  const opened = () => {
    const base = stepWindow(null, { record: SHA_A, runs: null, now: at(0) }).state;
    return stepWindow(base, { record: SHA_B, runs: null, now: at(1) });
  };

  it("the first reading is only a baseline; a new record opens the window", () => {
    const first = stepWindow(null, { record: SHA_A, runs: null, now: at(0) });
    expect(first.state).toMatchObject({ record: SHA_A, seen: true, open: null });
    expect(first.opened).toBeUndefined();
    const same = stepWindow(first.state, { record: SHA_A, runs: null, now: at(1) });
    expect(same.state.open).toBeNull();
    const o = opened();
    expect(o.opened).toEqual({ record: SHA_B, openedAt: at(1).toISOString(), closesBy: new Date(at(1).getTime() + RELEASE_WINDOW_LIMIT_MS).toISOString() });
    expect(o.state.open).toEqual(o.opened);
  });

  it("an unreadable CHANGELOG.md opens nothing and keeps the baseline; a first read after it is still only a baseline", () => {
    const blind = stepWindow(null, { record: undefined, runs: null, now: at(0) });
    expect(blind.state).toMatchObject({ seen: false, open: null });
    const first = stepWindow(blind.state, { record: SHA_A, runs: null, now: at(1) });
    expect(first.opened).toBeUndefined();
    const again = stepWindow(first.state, { record: undefined, runs: null, now: at(2) });
    expect(again.state.record).toBe(SHA_A);
  });

  it("closes when a Release run that started after it ends, on success and on failure", () => {
    for (const conclusion of ["success", "failure"]) {
      const o = opened().state;
      const going = stepWindow(o, { record: SHA_B, runs: [run(7, 30, "in_progress")], now: at(40) });
      expect(going.state.open).not.toBeNull();
      const done = stepWindow(going.state, {
        record: SHA_B,
        runs: [run(7, 30, "completed", conclusion, 50)],
        ...(conclusion === "success" ? { releaseRuns: { 7: true } } : {}),
        now: at(60),
      });
      expect(done.state.open).toBeNull();
      expect(done.closed).toMatchObject({ record: SHA_B, why: "release_ended", run: { id: 7, conclusion } });
      expect(done.state.last).toEqual(done.closed);
    }
  });

  it("BOS-4737: a skipped green Release run does not close an ordinary window; a real release, a refusal and the 36h limit work as specified", () => {
    const o = opened().state;
    // Scheduled run ends green with its release job skipped: the ordinary window stays open.
    const skipped = stepWindow(o, { record: SHA_B, runs: [run(13, 30, "completed", "success", 40)], releaseRuns: { 13: false }, now: at(45) });
    expect(skipped.closed).toBeUndefined();
    expect(skipped.state.open).not.toBeNull();
    // Jobs unreadable or missing: fail-safe, stays open.
    const unreadable = stepWindow(o, { record: SHA_B, runs: [run(13, 30, "completed", "success", 40)], releaseRuns: { 13: null }, now: at(45) });
    expect(unreadable.closed).toBeUndefined();
    expect(unreadable.state.open).not.toBeNull();
    const missing = stepWindow(o, { record: SHA_B, runs: [run(13, 30, "completed", "success", 40)], now: at(45) });
    expect(missing.closed).toBeUndefined();
    expect(missing.state.open).not.toBeNull();
    // A run that really ran its release job still closes the window.
    const released = stepWindow(o, { record: SHA_B, runs: [run(14, 30, "completed", "success", 40)], releaseRuns: { 14: true }, now: at(45) });
    expect(released.closed).toMatchObject({ why: "release_ended", run: { id: 14, conclusion: "success" } });
    expect(released.state.open).toBeNull();
    // A run refused before any tag was added closes an ordinary window as today.
    const refused = stepWindow(o, { record: SHA_B, runs: [run(15, 30, "completed", "failure", 40)], taggedRuns: { 15: false }, now: at(45) });
    expect(refused.closed).toMatchObject({ why: "release_ended", run: { id: 15, conclusion: "failure" } });
    expect(refused.state.open).toBeNull();
    // The 36-hour limit still closes a window that only skipped runs followed.
    const limitMin = RELEASE_WINDOW_LIMIT_MS / 60_000 + 1;
    const lapsed = stepWindow(o, { record: SHA_B, runs: [run(13, 30, "completed", "success", 40)], releaseRuns: { 13: false }, now: at(limitMin) });
    expect(lapsed.closed).toMatchObject({ why: "time_limit" });
    expect(lapsed.state.open).toBeNull();
  });

  it("a Release run that started before the record landed doesn't close it", () => {
    const o = opened().state;
    const s = stepWindow(o, { record: SHA_B, runs: [run(6, 0, "completed", "success", 3)], now: at(20) });
    expect(s.state.open).not.toBeNull();
    expect(s.closed).toBeUndefined();
  });

  it("a rehearsal of the Release neither closes the window nor keeps it open (BOS-4148)", () => {
    const o = opened().state;
    const rehearsal = (id: number, createdMin: number, status: "completed" | "in_progress") => ({ ...run(id, createdMin, status), name: "Release rehearsal" });
    const done = stepWindow(o, { record: SHA_B, runs: [rehearsal(7, 30, "completed")], now: at(40) });
    expect(done.closed).toBeUndefined();
    expect(done.state.open).not.toBeNull();
    const limitMin = RELEASE_WINDOW_LIMIT_MS / 60_000 + 1;
    const lapsed = stepWindow(o, { record: SHA_B, runs: [rehearsal(8, limitMin - 10, "in_progress")], now: at(limitMin) });
    expect(lapsed.closed).toMatchObject({ why: "time_limit" });
  });

  it("closes at the time limit with no Release run; a run still going then keeps it open until it ends", () => {
    const o = opened().state;
    const limitMin = RELEASE_WINDOW_LIMIT_MS / 60_000 + 1;
    const lapsed = stepWindow(o, { record: SHA_B, runs: [], now: at(limitMin) });
    expect(lapsed.closed).toMatchObject({ why: "time_limit" });
    expect(lapsed.state.open).toBeNull();

    const going = stepWindow(o, { record: SHA_B, runs: [run(9, limitMin - 10, "in_progress")], now: at(limitMin) });
    expect(going.closed).toBeUndefined();
    expect(going.state.open).toMatchObject({ record: SHA_B, runGoing: { id: 9 } });
    expect(Date.parse(going.state.open!.closesBy)).toBeGreaterThan(at(limitMin).getTime());
    const ended = stepWindow(going.state, { record: SHA_B, runs: [run(9, limitMin - 10, "completed", "failure", limitMin + 5)], now: at(limitMin + 6) });
    expect(ended.closed).toMatchObject({ why: "release_ended", run: { id: 9, conclusion: "failure" } });
  });

  it("a newer record while open starts a fresh window from now", () => {
    const o = opened().state;
    const newer = stepWindow(o, { record: SHA_A, runs: [], now: at(90) });
    expect(newer.opened).toMatchObject({ record: SHA_A, openedAt: at(90).toISOString() });
  });

  it("BOS-4157: a failed Release run after tagging keeps the window open as half-made until a Release run succeeds or the 36h limit passes", () => {
    const o = opened().state;
    const failed = stepWindow(o, { record: SHA_B, runs: [run(12, 30, "completed", "failure", 40)], taggedRuns: { 12: true }, version: "0.1.0-beta.5", now: at(45) });
    expect(failed.closed).toBeUndefined();
    expect(failed.halfMade).toMatchObject({ runId: 12, version: "0.1.0-beta.5" });
    expect(failed.state.open?.halfMade).toMatchObject({ runId: 12, version: "0.1.0-beta.5" });

    // A later refused run (before tagging) cannot close an already half-made release.
    const refusedAfter = stepWindow(failed.state, {
      record: SHA_B,
      runs: [run(12, 30, "completed", "failure", 40), run(13, 50, "completed", "failure", 52)],
      taggedRuns: { 12: true, 13: false },
      version: "0.1.0-beta.5",
      now: at(55),
    });
    expect(refusedAfter.closed).toBeUndefined();
    expect(refusedAfter.state.open?.halfMade?.runId).toBe(12);

    // A later successful Release run closes it.
    const finished = stepWindow(refusedAfter.state, {
      record: SHA_B,
      runs: [run(12, 30, "completed", "failure", 40), run(13, 50, "completed", "failure", 52), run(14, 70, "completed", "success", 80)],
      taggedRuns: { 12: true, 13: false },
      releaseRuns: { 14: true },
      version: "0.1.0-beta.5",
      now: at(85),
    });
    expect(finished.closed).toMatchObject({ why: "release_ended", run: { id: 14, conclusion: "success" } });
    expect(finished.state.open).toBeNull();

    // The 36-hour limit still closes a half-made release window.
    const limitMin = RELEASE_WINDOW_LIMIT_MS / 60_000 + 2;
    const lapsed = stepWindow(failed.state, { record: SHA_B, runs: [run(12, 30, "completed", "failure", 40)], taggedRuns: { 12: true }, version: "0.1.0-beta.5", now: at(limitMin) });
    expect(lapsed.closed).toMatchObject({ why: "time_limit", halfMade: { runId: 12, version: "0.1.0-beta.5" } });
    expect(lapsed.state.open).toBeNull();
  });

  it("BOS-4157: a green scheduled run that skipped its release job does not close a half-made release window; an unreadable job list keeps it open", () => {
    const o = opened().state;
    const failed = stepWindow(o, { record: SHA_B, runs: [run(12, 30, "completed", "failure", 40)], taggedRuns: { 12: true }, version: "0.1.0-beta.5", now: at(45) });
    expect(failed.state.open?.halfMade?.runId).toBe(12);

    // Scheduled run #13 ends green with its release job skipped: the half-made release is still waiting.
    const skipped = stepWindow(failed.state, {
      record: SHA_B,
      runs: [run(12, 30, "completed", "failure", 40), run(13, 50, "completed", "success", 55)],
      taggedRuns: { 12: true },
      releaseRuns: { 13: false },
      version: "0.1.0-beta.5",
      now: at(60),
    });
    expect(skipped.closed).toBeUndefined();
    expect(skipped.state.open?.halfMade?.runId).toBe(12);

    // A failed tagging run and a skipped green run in the same pass: still half-made.
    const both = stepWindow(o, {
      record: SHA_B,
      runs: [run(12, 30, "completed", "failure", 40), run(13, 50, "completed", "success", 55)],
      taggedRuns: { 12: true },
      releaseRuns: { 13: false },
      version: "0.1.0-beta.5",
      now: at(60),
    });
    expect(both.closed).toBeUndefined();
    expect(both.halfMade).toMatchObject({ runId: 12 });
    expect(both.state.open?.halfMade?.runId).toBe(12);

    // Jobs unreadable: fail-safe, keep the window open.
    const unreadable = stepWindow(failed.state, {
      record: SHA_B,
      runs: [run(12, 30, "completed", "failure", 40), run(13, 50, "completed", "success", 55)],
      taggedRuns: { 12: true },
      releaseRuns: { 13: null },
      version: "0.1.0-beta.5",
      now: at(60),
    });
    expect(unreadable.closed).toBeUndefined();
    expect(unreadable.state.open?.halfMade?.runId).toBe(12);

    // Missing releaseRuns for a green run also keeps it open (fail-safe, no job list read).
    const missing = stepWindow(failed.state, {
      record: SHA_B,
      runs: [run(12, 30, "completed", "failure", 40), run(13, 50, "completed", "success", 55)],
      taggedRuns: { 12: true },
      version: "0.1.0-beta.5",
      now: at(60),
    });
    expect(missing.closed).toBeUndefined();
    expect(missing.state.open?.halfMade?.runId).toBe(12);
  });

  it("BOS-4157: a new docs record keeps the half-made release until a Release run succeeds or the limit passes", () => {
    const o = opened().state;
    const failed = stepWindow(o, { record: SHA_B, runs: [run(12, 30, "completed", "failure", 40)], taggedRuns: { 12: true }, version: "0.1.0-beta.5", now: at(45) });
    expect(failed.state.open?.halfMade).toMatchObject({ runId: 12, version: "0.1.0-beta.5" });

    // A new record at minute 50 replaces the window but carries the half-made release with it.
    const newer = stepWindow(failed.state, { record: SHA_A, runs: [run(12, 30, "completed", "failure", 40)], now: at(50) });
    expect(newer.opened).toMatchObject({ record: SHA_A, openedAt: at(50).toISOString() });
    expect(newer.state.open?.halfMade).toMatchObject({ runId: 12, version: "0.1.0-beta.5" });

    // A run refused before tagging, started after the new record, cannot close the carried half-made release.
    const refused = stepWindow(newer.state, { record: SHA_A, runs: [run(13, 60, "completed", "failure", 62)], taggedRuns: { 13: false }, version: "0.1.0-beta.5", now: at(65) });
    expect(refused.closed).toBeUndefined();
    expect(refused.state.open?.halfMade?.runId).toBe(12);

    // A successful Release run still closes it.
    const ok = stepWindow(refused.state, { record: SHA_A, runs: [run(14, 70, "completed", "success", 72)], taggedRuns: {}, releaseRuns: { 14: true }, version: "0.1.0-beta.5", now: at(75) });
    expect(ok.closed).toMatchObject({ why: "release_ended", run: { id: 14, conclusion: "success" } });
    expect(ok.state.open).toBeNull();
  });

  it("BOS-4157: two tagged failures announce the half-made release once, not again on every sweep", () => {
    const o = opened().state;
    const runs = [run(12, 30, "completed", "failure", 40), run(13, 50, "completed", "failure", 55)];
    const first = stepWindow(o, { record: SHA_B, runs, taggedRuns: { 12: true, 13: true }, version: "0.1.0-beta.5", now: at(60) });
    expect(first.halfMade).toMatchObject({ runId: 13, version: "0.1.0-beta.5" });
    expect(first.state.open?.halfMade?.runId).toBe(13);

    const second = stepWindow(first.state, { record: SHA_B, runs, taggedRuns: { 12: true, 13: true }, version: "0.1.0-beta.5", now: at(62) });
    expect(second.halfMade).toBeUndefined();
    expect(second.state.open?.halfMade?.runId).toBe(13);
    const third = stepWindow(second.state, { record: SHA_B, runs, taggedRuns: { 12: true, 13: true }, version: "0.1.0-beta.5", now: at(64) });
    expect(third.halfMade).toBeUndefined();
  });
});

let shared: Awaited<ReturnType<typeof sharedDatabase>>;
let app: ReturnType<typeof buildApp> | undefined;
beforeAll(async () => {
  shared = await sharedDatabase();
});
afterEach(async () => {
  // test-lines-ok: lets the last background write settle before the database closes; nothing to poll for
  await new Promise((resolve) => setTimeout(resolve, 50));
});
afterAll(async () => {
  await (await app)?.app.close();
  await shared.close();
});

const HEAD = "c".repeat(40);
const PREP = { status: "prepared", commit: "f".repeat(40), tree: "9".repeat(40), targetSha: "1".repeat(40), branchSha: HEAD };

async function setup() {
  await shared.reset();
  const { db } = shared;
  const built = await (app ??= buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" }));
  const cookie = await signedInOwner(db);
  const req = (method: "GET" | "POST" | "PATCH" | "PUT", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const ceo = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Chief" })).json() as { id: string };
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json() as { id: string };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Customer app" })).json() as { id: string };
  await req("PATCH", `/api/projects/${project.id}`, { repoUrl: "https://github.com/example/customer-app.git", verifyCommand: "pnpm test" });
  await db.update(projects).set({ gitHost: "github", gitApiBase: "https://api.github.com" }).where(eq(projects.id, project.id));
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
  // Which files and unified diff each ticket's branch changes, as the runner's diff reports them (the gate records them on approval).
  const filesOf = new Map<string, string[]>();
  const diffOf = new Map<string, string>();
  const state = { prepares: 0, finishes: 0 };
  built.runners.connect(reg.runnerId, (c: RunnerCommand) => {
    const reply = (data: unknown) => queueMicrotask(() => built.runners.resolveReply({ requestId: (c as { requestId: string }).requestId, ok: true, data }));
    const tid = (c as { ticketId?: string }).ticketId ?? "";
    if (c.type === "workspace.diff") {
      const files = filesOf.get(tid) ?? ["src/a.ts"];
      const patch = diffOf.get(tid) ?? files.map((f) => `diff --git a/${f} b/${f}`).join("\n");
      const diff: WorkspaceDiff = { baseCommit: "a".repeat(40), head: HEAD, commits: [{ sha: HEAD, subject: "Work" }], files: files.map((path) => ({ path, added: 1, removed: 0 })), diff: patch, truncated: false };
      reply(diff);
    }
    if (c.type === "workspace.carried") reply({ carried: [] });
    if (c.type === "workspace.migrations") reply({ needed: false, reason: "Nothing taken." });
    if (c.type === "workspace.merge") {
      const x = c as unknown as { phase?: string; commit?: string };
      if (x.phase === "prepare") {
        state.prepares++;
        reply(PREP);
      } else {
        state.finishes++;
        reply({ status: "merged", commit: x.commit });
      }
    }
    return true;
  }, ["carried-check"]);
  await db.insert(settings).values({ key: "check_queue_mode", value: "server" });
  const newTicket = async (title: string, files: string[], patch?: string) => {
    const t = (await req("POST", `/api/projects/${project.id}/tickets`, { title, assigneeAgentId: worker.id, state: "review" })).json() as { id: string };
    await db.update(tickets).set({ branch: `bossman/${t.id}`, diffFiles: files }).where(eq(tickets.id, t.id));
    filesOf.set(t.id, files);
    if (patch !== undefined) diffOf.set(t.id, patch);
    // The quick check of the head passed, so nothing else holds it (BOS-2303).
    await db.insert(checkJobs).values({ companyId: company.id, projectId: project.id, ticketId: t.id, kind: "pre_review", scope: "quick", commit: HEAD, tree: `tree-${t.id}`, state: "passed", requestedBy: worker.id });
    await db.insert(reviewRequests).values({ ticketId: t.id, kind: "code", reviewerAgentId: ceo.id, round: 1, seq: 0, status: "approved" });
    return t;
  };
  const waitFor = async (what: () => Promise<boolean>, tries = 300) => {
    for (let i = 0; i < tries; i++) {
      if (await what()) return true;
      await new Promise((r) => setTimeout(r, 20));
    }
    return false;
  };
  const mergeJobs = (ticketId: string) => db.select().from(checkJobs).where(and(eq(checkJobs.ticketId, ticketId), eq(checkJobs.kind, "merge")));
  const passGate = async (ticketId: string) => {
    expect(await waitFor(async () => (await mergeJobs(ticketId)).length === 1)).toBe(true);
    const [gate] = await mergeJobs(ticketId);
    await db.update(checkJobs).set({ state: "passed", startedAt: new Date(), endedAt: new Date(), exitCode: 0 }).where(eq(checkJobs.id, gate!.id));
  };
  const landing = async (ticketId: string) => ((await req("GET", `/api/tickets/${ticketId}/landing`)).json() as { landing: { state: string; outcome?: string; text?: string } | null }).landing;
  const ticketRow = async (ticketId: string) => (await db.select().from(tickets).where(eq(tickets.id, ticketId)))[0]!;
  const openHolds = (ticketId: string) => db.select().from(reviewHolds).where(and(eq(reviewHolds.ticketId, ticketId), eq(reviewHolds.status, "open")));
  const lineRows = async (ticketId: string, event: string) =>
    (await db.select({ detail: activity.detail }).from(activity).where(and(eq(activity.ticketId, ticketId), eq(activity.kind, "merge_line")))).map((r) => r.detail as Record<string, unknown>).filter((d) => d.event === event);
  const setWindow = async (s: ReleaseWindowState) => {
    await db.insert(settings).values({ key: releaseWindowKey(project.id), value: s }).onConflictDoUpdate({ target: settings.key, set: { value: s } });
  };
  const openWindow = () => {
    const now = new Date();
    return setWindow({ record: SHA_B, seen: true, checkedAt: now.toISOString(), open: { record: SHA_B, openedAt: now.toISOString(), closesBy: new Date(now.getTime() + RELEASE_WINDOW_LIMIT_MS).toISOString() } });
  };
  const closeWindow = () => setWindow({ record: SHA_B, seen: true, checkedAt: new Date().toISOString(), open: null });
  return { db, built, req, company, project, ceo, worker, newTicket, waitFor, mergeJobs, passGate, landing, ticketRow, openHolds, lineRows, openWindow, closeWindow, setWindow, state };
}

describe("the merge gate while the release window is open (BOS-3211)", () => {
  it("holds an approved workflow-file change in Passed, held with its approvals kept, and merges it by itself once the window closes", async () => {
    const c = await setup();
    await c.openWindow();
    const t = await c.newTicket("Bump the CI action", [".github/workflows/ci.yml"]);
    expect((await mergeHolds(c.db, t.id)).map((h) => h.kind)).toEqual(["release_window"]);

    const r = await c.req("POST", `/api/tickets/${t.id}/review`, { verdict: "approved" });
    expect(r.statusCode).toBeLessThan(300);
    expect(r.json()).toMatchObject({ outcome: "held" });
    expect(await c.openHolds(t.id)).toEqual([expect.objectContaining({ reviewerAgentId: null, reviewRequestId: null })]);
    expect((await c.ticketRow(t.id)).systemState).toBe("review");
    expect(c.state.prepares).toBe(0);
    expect(await c.lineRows(t.id, "hold_started")).toEqual([expect.objectContaining({ hold: "release_window", note: expect.stringContaining("release window (closes when a Release run releases or is refused") })]);
    // Approvals kept.
    const reviews = await c.db.select().from(reviewRequests).where(eq(reviewRequests.ticketId, t.id));
    expect(reviews.every((x) => x.status === "approved")).toBe(true);

    // The Merges tab and server_status show the window, why, and the held row.
    const queue = (await c.req("GET", `/api/companies/${c.company.id}/merge-queue`)).json() as { waiting: Array<{ ticketId: string; state: string; label: string; stuck: boolean }>; releaseWindows?: Array<{ why: string; closes: string }> };
    expect(queue.waiting.find((w) => w.ticketId === t.id)).toMatchObject({ state: "held", stuck: false, label: expect.stringContaining("release window (closes when a Release run releases or is refused") });
    expect(queue.releaseWindows).toEqual([expect.objectContaining({ why: expect.stringContaining(`docs check up to ${SHA_B.slice(0, 12)}`), closes: expect.stringContaining("releases or is refused") })]);
    const status = (await c.built.serverStatus.status(c.company.id)) as { releaseWindows: Array<{ record: string; why: string }> | null };
    expect(status.releaseWindows).toEqual([expect.objectContaining({ record: SHA_B, why: expect.stringContaining(".github/workflows/") })]);

    // The release sweep leaves it alone while the window is open.
    expect(await c.built.review.releaseHolds(t.id)).toEqual([]);

    // The window closes: the sweep releases it and the whole gate runs on the same head.
    await c.closeWindow();
    expect(await mergeHolds(c.db, t.id)).toEqual([expect.objectContaining({ kind: "hold" })]);
    expect(await c.built.review.releaseHolds(t.id)).toEqual([t.id]);
    expect(await c.openHolds(t.id)).toEqual([]);
    await c.passGate(t.id);
    expect(await c.waitFor(async () => (await c.landing(t.id))?.state === "finished")).toBe(true);
    expect(c.state.finishes).toBe(1);
    expect((await c.req("GET", `/api/companies/${c.company.id}/merge-queue`)).json()).not.toHaveProperty("releaseWindows");
  });

  it("merges a change that doesn't touch workflow files as normal while the window is open", async () => {
    const c = await setup();
    await c.openWindow();
    const t = await c.newTicket("Fix a typo", ["src/a.ts", ".github/dependabot.yml"]);
    expect(await mergeHolds(c.db, t.id)).toEqual([]);
    const r = await c.req("POST", `/api/tickets/${t.id}/review`, { verdict: "approved" });
    expect(r.json()).not.toMatchObject({ outcome: "held" });
    await c.passGate(t.id);
    expect(await c.waitFor(async () => (await c.landing(t.id))?.state === "finished")).toBe(true);
    expect(c.state.finishes).toBe(1);
    expect(await c.openHolds(t.id)).toEqual([]);
  });

  it("a window that opens while a workflow change's check runs still stops it before the push", async () => {
    const c = await setup();
    const t = await c.newTicket("Bump the CI action", [".github/workflows/ci.yml"]);
    await c.req("POST", `/api/tickets/${t.id}/review`, { verdict: "approved" });
    expect(await c.waitFor(async () => c.state.prepares === 1)).toBe(true);
    // The gate's check is already running (a queued one is stopped by the BOS-1833 re-read instead): only the push-time read can stop it.
    expect(await c.waitFor(async () => (await c.mergeJobs(t.id)).length === 1)).toBe(true);
    const [gate] = await c.mergeJobs(t.id);
    await c.db.update(checkJobs).set({ state: "running", startedAt: new Date() }).where(eq(checkJobs.id, gate!.id));
    await c.openWindow();
    await c.passGate(t.id);
    expect(await c.lineRows(t.id, "check_ended")).not.toContainEqual(expect.objectContaining({ why: "the merge was held while the check waited" }));
    expect(await c.waitFor(async () => (await c.landing(t.id))?.state === "finished")).toBe(true);
    expect(c.state.finishes).toBe(0);
    expect(await c.openHolds(t.id)).toHaveLength(1);
    expect((await c.ticketRow(t.id)).systemState).toBe("review");
  });
});

describe("the service reads main through the git host (BOS-3211)", () => {
  it("opens on a new record, closes when the Release run ends, and starts held merges again", async () => {
    const c = await setup();
    const host = { text: changelog(SHA_A) as string | null, runs: [] as WorkflowRun[], reads: [] as string[] };
    let clock = at(0);
    let closedCalls = 0;
    const svc = releaseWindowService(c.db, {
      gitHosts: {
        fileText: async (cfg, _token, path, ref) => (host.reads.push(`${cfg.owner}/${cfg.repo}:${path}@${ref}`), host.text),
        runsOfWorkflow: async (_cfg, _token, file, _branch, limit) => (host.reads.push(`runs:${file}`, `limit:${limit}`), host.runs),
      },
      gitToken: async () => "token-for-test",
      onClosed: async () => void closedCalls++,
      now: () => clock,
    });
    expect(await svc.run(c.project.id)).toEqual({ checked: 1, opened: 0, closed: 0 });
    // The repo and file come from the project and the repo's own conventions.
    expect(host.reads).toEqual(["example/customer-app:CHANGELOG.md@main"]);
    host.text = changelog(SHA_B);
    clock = at(5);
    expect(await svc.run(c.project.id)).toMatchObject({ opened: 1 });
    expect((await readWindowState(c.db, c.project.id))?.open).toMatchObject({ record: SHA_B, openedAt: at(5).toISOString() });
    host.runs = [run(11, 30, "completed", "failure", 40)];
    clock = at(45);
    expect(await svc.run(c.project.id)).toMatchObject({ closed: 1 });
    expect(host.reads).toContain("runs:release.yml");
    // Rehearsals share that file, so one page of runs, not the 10 it used to take.
    expect(host.reads).toContain("limit:100");
    expect(closedCalls).toBe(1);
    const s = await readWindowState(c.db, c.project.id);
    expect(s?.open).toBeNull();
    expect(s?.last).toMatchObject({ why: "release_ended", run: { id: 11, conclusion: "failure" } });
    const kinds = (await c.db.select({ kind: activity.kind }).from(activity).where(eq(activity.companyId, c.company.id))).map((r) => r.kind);
    expect(kinds).toEqual(expect.arrayContaining(["release_window_opened", "release_window_closed"]));
  });

  it("does nothing for a project not on GitHub or with no token", async () => {
    const c = await setup();
    const reads: string[] = [];
    const svc = releaseWindowService(c.db, { gitHosts: { fileText: async () => (reads.push("x"), changelog(SHA_A)), runsOfWorkflow: async () => [] }, gitToken: async () => undefined });
    await svc.run(c.project.id);
    expect(reads).toEqual([]);
    expect(await readWindowState(c.db, c.project.id)).toBeNull();
  });
});

describe("half-made release, docs-record hold, CEO override and repos without Release (BOS-4157)", () => {
  const versionedChangelog = (sha: string, version: string) =>
    `# What's new\n\n<!-- Docs checked up to ${sha} -->\n\n## 11 December 2026\n\n**In image ${version}**\n\n- A line.\n`;

  const run12Jobs: WorkflowJob[] = [
    { id: 1, name: "resolve", status: "completed", conclusion: "success", url: "", steps: [{ number: 1, name: "Docs gate", status: "completed", conclusion: "success" }] },
    {
      id: 2,
      name: "release",
      status: "completed",
      conclusion: "failure",
      url: "",
      steps: [
        { number: 1, name: "The workflow files still match main's (checked again after the add-ons build, before any version tag)", status: "completed", conclusion: "success" },
        { number: 2, name: "Add the version and beta tags (the same digests, nothing is rebuilt)", status: "completed", conclusion: "success" },
        { number: 3, name: "Write release.json from what the registries now hold, and sign it", status: "completed", conclusion: "failure" },
      ],
    },
  ];

  const refusedBeforeTagJobs: WorkflowJob[] = [
    { id: 1, name: "resolve", status: "completed", conclusion: "failure", url: "", steps: [{ number: 1, name: "Docs gate", status: "completed", conclusion: "failure" }] },
  ];

  const releaseRanJobs: WorkflowJob[] = [
    { id: 1, name: "resolve", status: "completed", conclusion: "success", url: "", steps: [] },
    { id: 2, name: "release", status: "completed", conclusion: "success", url: "", steps: [] },
  ];

  const releaseSkippedJobs: WorkflowJob[] = [
    { id: 1, name: "resolve", status: "completed", conclusion: "success", url: "", steps: [] },
    { id: 2, name: "release", status: "completed", conclusion: "skipped", url: "", steps: [] },
  ];

  const docsRecordPatch = (from: string, to: string) =>
    [
      "diff --git a/CHANGELOG.md b/CHANGELOG.md",
      "--- a/CHANGELOG.md",
      "+++ b/CHANGELOG.md",
      "@@ -1,3 +1,3 @@",
      `-<!-- Docs checked up to ${from} -->`,
      `+<!-- Docs checked up to ${to} -->`,
    ].join("\n");

  const plainChangelogPatch = [
    "diff --git a/CHANGELOG.md b/CHANGELOG.md",
    "--- a/CHANGELOG.md",
    "+++ b/CHANGELOG.md",
    "@@ -5,2 +5,3 @@",
    "+- Plain What's new entry.",
  ].join("\n");

  it("replays run #12: failed after version tags stays held with plain half-made wording, and a later success closes it", async () => {
    const c = await setup();
    const now = new Date();
    const mins = (m: number) => new Date(now.getTime() + m * 60_000);
    const runAt = (id: number, createdMin: number, status: "completed" | "in_progress", conclusion: string | null, updatedMin = createdMin + 5): WorkflowRun => ({
      ...run(id, 0, status, conclusion),
      createdAt: mins(createdMin).toISOString(),
      updatedAt: mins(updatedMin).toISOString(),
    });
    const host = { text: versionedChangelog(SHA_A, "0.1.0-beta.4"), runs: [] as WorkflowRun[], jobs: new Map<number, WorkflowJob[]>() };
    let clock = mins(-60);
    const svc = releaseWindowService(c.db, {
      gitHosts: {
        fileText: async () => host.text,
        runsOfWorkflow: async () => host.runs,
        runJobs: async (_cfg, _token, runId) => host.jobs.get(runId) ?? [],
      },
      gitToken: async () => "token-for-test",
      onClosed: () => c.built.review.releaseHolds(),
      now: () => clock,
    });
    // Baseline, then new docs record opens the window.
    await svc.run(c.project.id);
    host.text = versionedChangelog(SHA_B, "0.1.0-beta.5");
    clock = mins(-30);
    expect(await svc.run(c.project.id)).toMatchObject({ opened: 1 });

    // Run #12 starts while the window is open and fails at signing after tagging images.
    host.runs = [runAt(12, -20, "completed", "failure", -10)];
    host.jobs.set(12, run12Jobs);
    clock = mins(-5);
    expect(await svc.run(c.project.id)).toMatchObject({ closed: 0 });
    const afterFail = await readWindowState(c.db, c.project.id);
    expect(afterFail?.open?.halfMade).toMatchObject({ runId: 12, version: "0.1.0-beta.5" });

    // A ticket changing .github/workflows/ stays held, with plain half-made wording naming 0.1.0-beta.5.
    const wf = await c.newTicket("Retry cosign in CI", [".github/workflows/ci.yml"]);
    const res = await c.req("POST", `/api/tickets/${wf.id}/review`, { verdict: "approved" });
    expect(res.json()).toMatchObject({ outcome: "held" });
    expect(await c.lineRows(wf.id, "hold_started")).toEqual([
      expect.objectContaining({
        hold: "release_window",
        note: expect.stringContaining("half-made release of 0.1.0-beta.5 is waiting to be finished"),
      }),
    ]);
    const queue = (await c.req("GET", `/api/companies/${c.company.id}/merge-queue`)).json() as {
      waiting: Array<{ ticketId: string; state: string; label: string }>;
      releaseWindows?: Array<{ why: string; closes: string }>;
    };
    expect(queue.waiting.find((w) => w.ticketId === wf.id)?.label).toContain("half-made release of 0.1.0-beta.5 is waiting to be finished");
    expect(queue.releaseWindows?.[0]?.why).toContain("half-made release of 0.1.0-beta.5 is waiting to be finished");

    // Release sweep leaves it held while run #12's half-made release waits.
    expect(await c.built.review.releaseHolds(wf.id)).toEqual([]);

    // Scheduled run #13 ends green with its release job skipped: the half-made release still waits and stays held.
    host.runs = [...host.runs, runAt(13, -2, "completed", "success", -1)];
    host.jobs.set(13, releaseSkippedJobs);
    clock = mins(0);
    expect(await svc.run(c.project.id)).toMatchObject({ closed: 0 });
    expect((await readWindowState(c.db, c.project.id))?.open?.halfMade).toMatchObject({ runId: 12, version: "0.1.0-beta.5" });
    expect(await c.openHolds(wf.id)).toHaveLength(1);
    expect(await c.built.review.releaseHolds(wf.id)).toEqual([]);

    // Run #14 succeeds and really runs its release job: closes the window and releases the held workflow ticket to merge.
    host.runs = [...host.runs, runAt(14, 1, "completed", "success", 2)];
    host.jobs.set(14, releaseRanJobs);
    clock = mins(5);
    expect(await svc.run(c.project.id)).toMatchObject({ closed: 1 });
    expect((await readWindowState(c.db, c.project.id))?.open).toBeNull();
    expect(await c.openHolds(wf.id)).toEqual([]);
    await c.passGate(wf.id);
    expect(await c.waitFor(async () => (await c.landing(wf.id))?.state === "finished")).toBe(true);
    expect(c.state.finishes).toBe(1);
  });

  it("BOS-4737: a skipped scheduled run leaves the ordinary window open, so workflow and docs-record changes stay held when a later run fails after tagging", async () => {
    const c = await setup();
    const now = new Date();
    const mins = (m: number) => new Date(now.getTime() + m * 60_000);
    const runAt = (id: number, createdMin: number, status: "completed" | "in_progress", conclusion: string | null, updatedMin = createdMin + 5): WorkflowRun => ({
      ...run(id, 0, status, conclusion),
      createdAt: mins(createdMin).toISOString(),
      updatedAt: mins(updatedMin).toISOString(),
    });
    const host = { text: versionedChangelog(SHA_A, "0.1.0-beta.4"), runs: [] as WorkflowRun[], jobs: new Map<number, WorkflowJob[]>() };
    let clock = mins(-60);
    const svc = releaseWindowService(c.db, {
      gitHosts: {
        fileText: async () => host.text,
        runsOfWorkflow: async () => host.runs,
        runJobs: async (_cfg, _token, runId) => host.jobs.get(runId) ?? [],
      },
      gitToken: async () => "token-for-test",
      onClosed: () => c.built.review.releaseHolds(),
      now: () => clock,
    });
    // Baseline, then a new docs record opens an ordinary (not half-made) window.
    await svc.run(c.project.id);
    host.text = versionedChangelog(SHA_B, "0.1.0-beta.5");
    clock = mins(-55);
    expect(await svc.run(c.project.id)).toMatchObject({ opened: 1 });
    expect((await readWindowState(c.db, c.project.id))?.open?.halfMade).toBeUndefined();

    const wf = await c.newTicket("Edit workflow during release", [".github/workflows/ci.yml"]);
    const docs = await c.newTicket("Update docs record", ["CHANGELOG.md"], docsRecordPatch(SHA_B, "d".repeat(40)));
    expect((await c.req("POST", `/api/tickets/${wf.id}/review`, { verdict: "approved" })).json()).toMatchObject({ outcome: "held" });
    expect((await c.req("POST", `/api/tickets/${docs.id}/review`, { verdict: "approved" })).json()).toMatchObject({ outcome: "held" });
    expect(await c.openHolds(wf.id)).toHaveLength(1);
    expect(await c.openHolds(docs.id)).toHaveLength(1);

    // Scheduled run #13 ends green with its release job skipped: the ordinary window stays open and both stay held.
    host.runs = [runAt(13, -50, "completed", "success", -48)];
    host.jobs.set(13, releaseSkippedJobs);
    clock = mins(-45);
    expect(await svc.run(c.project.id)).toMatchObject({ closed: 0 });
    expect((await readWindowState(c.db, c.project.id))?.open).toMatchObject({ record: SHA_B });
    expect(await c.openHolds(wf.id)).toHaveLength(1);
    expect(await c.openHolds(docs.id)).toHaveLength(1);
    expect(await c.built.review.releaseHolds(wf.id)).toEqual([]);
    expect(await c.built.review.releaseHolds(docs.id)).toEqual([]);

    // Later run #14 fails after adding the version tags: still held, now as a half-made release.
    host.runs = [...host.runs, runAt(14, -40, "completed", "failure", -35)];
    host.jobs.set(14, run12Jobs);
    clock = mins(-30);
    expect(await svc.run(c.project.id)).toMatchObject({ closed: 0 });
    expect((await readWindowState(c.db, c.project.id))?.open?.halfMade).toMatchObject({ runId: 14, version: "0.1.0-beta.5" });
    expect(await c.openHolds(wf.id)).toHaveLength(1);
    expect(await c.openHolds(docs.id)).toHaveLength(1);
    expect(await c.built.review.releaseHolds(wf.id)).toEqual([]);
    expect(await c.built.review.releaseHolds(docs.id)).toEqual([]);

    // The 36-hour limit still closes the window and lets both held tickets merge.
    clock = new Date(mins(-55).getTime() + RELEASE_WINDOW_LIMIT_MS + 60_000);
    expect(await svc.run(c.project.id)).toMatchObject({ closed: 1 });
    expect((await readWindowState(c.db, c.project.id))?.open).toBeNull();
    expect(await c.openHolds(wf.id)).toEqual([]);
    expect(await c.openHolds(docs.id)).toEqual([]);
  });

  it("closes as today when a Release run is refused before any tag is added, and at the 36-hour limit", async () => {
    const c = await setup();
    const host = { text: versionedChangelog(SHA_A, "0.1.0-beta.4"), runs: [] as WorkflowRun[], jobs: new Map<number, WorkflowJob[]>() };
    let clock = at(0);
    const svc = releaseWindowService(c.db, {
      gitHosts: {
        fileText: async () => host.text,
        runsOfWorkflow: async () => host.runs,
        runJobs: async (_cfg, _token, runId) => host.jobs.get(runId) ?? [],
      },
      gitToken: async () => "token-for-test",
      now: () => clock,
    });
    await svc.run(c.project.id);
    host.text = versionedChangelog(SHA_B, "0.1.0-beta.5");
    clock = at(5);
    expect(await svc.run(c.project.id)).toMatchObject({ opened: 1 });

    // Refused at the docs gate (no tags added) -> closes immediately as today.
    host.runs = [run(20, 10, "completed", "failure", 12)];
    host.jobs.set(20, refusedBeforeTagJobs);
    clock = at(15);
    expect(await svc.run(c.project.id)).toMatchObject({ closed: 1 });
    expect((await readWindowState(c.db, c.project.id))?.open).toBeNull();

    // Open a new window, fail after tagging, then pass the 36-hour limit -> closes on time_limit.
    host.text = versionedChangelog(SHA_A, "0.1.0-beta.6");
    host.runs = [];
    clock = at(20);
    expect(await svc.run(c.project.id)).toMatchObject({ opened: 1 });
    host.runs = [run(21, 25, "completed", "failure", 30)];
    host.jobs.set(21, run12Jobs);
    clock = at(35);
    expect(await svc.run(c.project.id)).toMatchObject({ closed: 0 });
    clock = at(20 + RELEASE_WINDOW_LIMIT_MS / 60_000 + 1);
    expect(await svc.run(c.project.id)).toMatchObject({ closed: 1 });
    expect((await readWindowState(c.db, c.project.id))?.last).toMatchObject({ why: "time_limit", halfMade: { runId: 21, version: "0.1.0-beta.6" } });
    // The 36-hour summary says the half-made release was not finished, not that no Release run happened.
    const closedRows = await c.db.select({ summary: activity.summary }).from(activity).where(and(eq(activity.companyId, c.company.id), eq(activity.kind, "release_window_closed")));
    expect(closedRows.some((r) => r.summary.includes("36 hours passed and the half-made release of 0.1.0-beta.6 was not finished"))).toBe(true);
  });

  it("holds a ticket that changes the Docs checked up to line in CHANGELOG.md (BOS-4120 shape), but lets plain CHANGELOG.md edits merge", async () => {
    const c = await setup();
    const now = new Date();
    await c.setWindow({
      record: SHA_B,
      seen: true,
      checkedAt: now.toISOString(),
      open: {
        record: SHA_B,
        openedAt: now.toISOString(),
        closesBy: new Date(now.getTime() + RELEASE_WINDOW_LIMIT_MS).toISOString(),
        halfMade: { runId: 12, url: "https://github.example.com/runs/12", version: "0.1.0-beta.5", failedAt: now.toISOString() },
      },
    });

    // BOS-4120 shape: writes a new "Docs checked up to" sha while the previous record's release is half-made.
    const docsRec = await c.newTicket("Pre-release docs pass", ["CHANGELOG.md"], docsRecordPatch(SHA_B, "d".repeat(40)));
    const r1 = await c.req("POST", `/api/tickets/${docsRec.id}/review`, { verdict: "approved" });
    expect(r1.json()).toMatchObject({ outcome: "held" });
    expect(await c.lineRows(docsRec.id, "hold_started")).toEqual([
      expect.objectContaining({ hold: "release_window", note: expect.stringContaining("half-made release of 0.1.0-beta.5 is waiting to be finished") }),
    ]);
    const docsQueue = (await c.req("GET", `/api/companies/${c.company.id}/merge-queue`)).json() as { waiting: Array<{ ticketId: string; next: string }> };
    const docsRow = docsQueue.waiting.find((w) => w.ticketId === docsRec.id);
    expect(docsRow?.next).toContain('It changes the "Docs checked up to" line in CHANGELOG.md');
    expect(docsRow?.next).not.toContain("It changes workflow files");
    expect(c.state.prepares).toBe(0);

    // Ordinary What's new edit in CHANGELOG.md (does not touch the record line): merges as normal.
    const plain = await c.newTicket("Add What's new bullet", ["CHANGELOG.md"], plainChangelogPatch);
    const r2 = await c.req("POST", `/api/tickets/${plain.id}/review`, { verdict: "approved" });
    expect(r2.json()).not.toMatchObject({ outcome: "held" });
    await c.passGate(plain.id);
    expect(await c.waitFor(async () => (await c.landing(plain.id))?.state === "finished")).toBe(true);
    expect(c.state.finishes).toBe(1);
    // The docs-record ticket is still held.
    expect(await c.openHolds(docsRec.id)).toHaveLength(1);
  });

  it("lets the CEO override one held ticket by hand with a reason, keeping who and why on the merge record while others stay held", async () => {
    const c = await setup();
    await c.openWindow();
    const first = await c.newTicket("Urgent CI fix", [".github/workflows/ci.yml"]);
    const second = await c.newTicket("Routine CI tidy", [".github/workflows/ci.yml"]);
    await c.req("POST", `/api/tickets/${first.id}/review`, { verdict: "approved" });
    await c.req("POST", `/api/tickets/${second.id}/review`, { verdict: "approved" });
    expect(await c.openHolds(first.id)).toHaveLength(1);
    expect(await c.openHolds(second.id)).toHaveLength(1);

    // A non-CEO agent cannot release a release-window hold.
    await expect(c.built.review.releaseHold(first.id, { name: "Engineer", agentId: c.worker.id, isCeo: false }, { companyId: c.company.id, reason: "Trying" })).rejects.toThrow(/Only the reviewer/);
    // The CEO must give a reason.
    await expect(c.built.review.releaseHold(first.id, { name: "Chief", agentId: c.ceo.id, isCeo: true }, { companyId: c.company.id })).rejects.toThrow(/Give a reason/);

    // CEO lets the first ticket through with a reason: it merges, the second stays held.
    const why = "Owner aborted beta.5 and asked to land this workflow fix first";
    const rel = await c.built.review.releaseHold(first.id, { name: "Chief", agentId: c.ceo.id, isCeo: true }, { companyId: c.company.id, background: true, reason: why });
    expect(rel.outcome).toBe("released");
    await c.passGate(first.id);
    expect(await c.waitFor(async () => (await c.landing(first.id))?.state === "finished")).toBe(true);
    expect(c.state.finishes).toBe(1);

    // Second ticket is untouched and still held.
    expect(await c.openHolds(second.id)).toHaveLength(1);
    expect((await mergeHolds(c.db, second.id)).map((h) => h.kind)).toContain("release_window");

    // The merge record (and its merge_line_records export) keeps who did it and why.
    const rows = await c.db.select({ ticketId: activity.ticketId, at: activity.at, detail: activity.detail }).from(activity).where(and(eq(activity.ticketId, first.id), eq(activity.kind, "merge_line")));
    const override = rows.map((r) => exportRow({ ticketId: r.ticketId, at: r.at, detail: r.detail as Record<string, unknown> })).find((r) => r.event === "hold_overridden");
    expect(override).toMatchObject({ event: "hold_overridden", hold: "release_window", by: "Chief", note: why });
  });

  it("lets the owner release a release-window hold from the ticket page (the page sends no reason) and records it", async () => {
    const c = await setup();
    await c.openWindow();
    const t = await c.newTicket("Workflow fix", [".github/workflows/ci.yml"]);
    await c.req("POST", `/api/tickets/${t.id}/review`, { verdict: "approved" });
    expect(await c.openHolds(t.id)).toHaveLength(1);

    // The ticket page's "Release hold" button posts no body, so this is the request the owner really sends.
    const rel = await c.req("POST", `/api/tickets/${t.id}/hold/release`);
    expect(rel.statusCode).toBeLessThan(300);
    expect(rel.json()).toMatchObject({ outcome: "released" });
    await c.passGate(t.id);
    expect(await c.waitFor(async () => (await c.landing(t.id))?.state === "finished")).toBe(true);
    expect(c.state.finishes).toBe(1);

    const rows = await c.db.select({ ticketId: activity.ticketId, at: activity.at, detail: activity.detail }).from(activity).where(and(eq(activity.ticketId, t.id), eq(activity.kind, "merge_line")));
    const override = rows.map((r) => exportRow({ ticketId: r.ticketId, at: r.at, detail: r.detail as Record<string, unknown> })).find((r) => r.event === "hold_overridden");
    expect(override).toMatchObject({ event: "hold_overridden", hold: "release_window", by: "leon", note: "released by the owner from the ticket page" });
  });

  it("does nothing for a company whose repo has no Release workflow", async () => {
    const c = await setup();
    let clock = at(0);
    const host = { text: changelog(SHA_A) };
    const svc = releaseWindowService(c.db, {
      gitHosts: {
        fileText: async () => host.text,
        runsOfWorkflow: async () => {
          throw new GitHostError(404, "Not Found");
        },
      },
      gitToken: async () => "token-for-test",
      now: () => clock,
    });
    await svc.run(c.project.id);
    host.text = changelog(SHA_B);
    clock = at(5);
    expect(await svc.run(c.project.id)).toEqual({ checked: 1, opened: 0, closed: 0 });
    expect((await readWindowState(c.db, c.project.id))?.open).toBeNull();

    // Workflow and docs-record changes merge without any hold.
    const t = await c.newTicket("Edit workflow", [".github/workflows/ci.yml"]);
    expect(await mergeHolds(c.db, t.id)).toEqual([]);
    const r = await c.req("POST", `/api/tickets/${t.id}/review`, { verdict: "approved" });
    expect(r.json()).not.toMatchObject({ outcome: "held" });
    await c.passGate(t.id);
    expect(await c.waitFor(async () => (await c.landing(t.id))?.state === "finished")).toBe(true);
    expect(c.state.finishes).toBe(1);
  });

  // BOS-3955 review rule (a change to when a merge is held): earlier rules this change touches are BOS-3211/BOS-3925
  // (the open window holds workflow-file changes and they merge by themselves once it closes), BOS-4148 (a rehearsal
  // neither closes nor keeps the window open), and BOS-4157's own additions (half-made releases, docs-record holds,
  // overrides, no-Release repos). Tests for each are above; this adds the restart mid-wait, 1/3/5 check slots, and the
  // live hold/takeover replay in merge-holds-replay.test.ts.
  it("BOS-3955: a server restart mid-wait keeps the half-made window and its hold in the database, and a later success releases them", async () => {
    const c = await setup();
    const now = new Date();
    const mins = (m: number) => new Date(now.getTime() + m * 60_000);
    const runAt = (id: number, createdMin: number, status: "completed" | "in_progress", conclusion: string | null, updatedMin = createdMin + 5): WorkflowRun => ({
      ...run(id, 0, status, conclusion),
      createdAt: mins(createdMin).toISOString(),
      updatedAt: mins(updatedMin).toISOString(),
    });
    const host = { text: versionedChangelog(SHA_A, "0.1.0-beta.4"), runs: [] as WorkflowRun[], jobs: new Map<number, WorkflowJob[]>() };
    let clock = mins(-60);
    const gitHosts = {
      fileText: async () => host.text,
      runsOfWorkflow: async () => host.runs,
      runJobs: async (_cfg: unknown, _token: unknown, runId: number) => host.jobs.get(runId) ?? [],
    };
    const svc = releaseWindowService(c.db, { gitHosts, gitToken: async () => "token-for-test", now: () => clock });
    await svc.run(c.project.id);
    host.text = versionedChangelog(SHA_B, "0.1.0-beta.5");
    clock = mins(-30);
    expect(await svc.run(c.project.id)).toMatchObject({ opened: 1 });
    host.runs = [runAt(12, -20, "completed", "failure", -10)];
    host.jobs.set(12, run12Jobs);
    clock = mins(-5);
    expect(await svc.run(c.project.id)).toMatchObject({ closed: 0 });
    const wf = await c.newTicket("Restart workflow fix", [".github/workflows/ci.yml"]);
    await c.req("POST", `/api/tickets/${wf.id}/review`, { verdict: "approved" });
    expect(await c.openHolds(wf.id)).toHaveLength(1);

    // Restart: a fresh service and fresh database reads carry no in-memory state.
    const svcAfterRestart = releaseWindowService(c.db, { gitHosts, gitToken: async () => "token-for-test", now: () => clock });
    expect(await svcAfterRestart.run(c.project.id)).toMatchObject({ closed: 0 });
    expect((await readWindowState(c.db, c.project.id))?.open?.halfMade).toMatchObject({ runId: 12, version: "0.1.0-beta.5" });
    expect(await c.openHolds(wf.id)).toHaveLength(1);
    expect((await mergeHolds(c.db, wf.id)).map((h) => h.kind)).toContain("release_window");

    host.runs = [...host.runs, runAt(13, -2, "completed", "success", -1)];
    host.jobs.set(13, releaseRanJobs);
    clock = mins(0);
    expect(await svcAfterRestart.run(c.project.id)).toMatchObject({ closed: 1 });
    expect(await c.built.review.releaseHolds(wf.id)).toEqual([wf.id]);
    expect(await c.openHolds(wf.id)).toEqual([]);
    await c.passGate(wf.id);
    expect(await c.waitFor(async () => (await c.landing(wf.id))?.state === "finished")).toBe(true);
    expect(c.state.finishes).toBe(1);
  });

  it("BOS-3955 / BOS-4737: a server restart mid-wait keeps an ordinary window open after a skipped green run and its holds in the database", async () => {
    const c = await setup();
    const now = new Date();
    const mins = (m: number) => new Date(now.getTime() + m * 60_000);
    const runAt = (id: number, createdMin: number, status: "completed" | "in_progress", conclusion: string | null, updatedMin = createdMin + 5): WorkflowRun => ({
      ...run(id, 0, status, conclusion),
      createdAt: mins(createdMin).toISOString(),
      updatedAt: mins(updatedMin).toISOString(),
    });
    const host = { text: versionedChangelog(SHA_A, "0.1.0-beta.4"), runs: [] as WorkflowRun[], jobs: new Map<number, WorkflowJob[]>() };
    let clock = mins(-60);
    const gitHosts = {
      fileText: async () => host.text,
      runsOfWorkflow: async () => host.runs,
      runJobs: async (_cfg: unknown, _token: unknown, runId: number) => host.jobs.get(runId) ?? [],
    };
    const svc = releaseWindowService(c.db, { gitHosts, gitToken: async () => "token-for-test", onClosed: () => c.built.review.releaseHolds(), now: () => clock });
    await svc.run(c.project.id);
    host.text = versionedChangelog(SHA_B, "0.1.0-beta.5");
    clock = mins(-30);
    expect(await svc.run(c.project.id)).toMatchObject({ opened: 1 });

    // Scheduled run #13 ends green with its release job skipped: the ordinary window stays open.
    host.runs = [runAt(13, -20, "completed", "success", -15)];
    host.jobs.set(13, releaseSkippedJobs);
    clock = mins(-10);
    expect(await svc.run(c.project.id)).toMatchObject({ closed: 0 });
    expect((await readWindowState(c.db, c.project.id))?.open).toMatchObject({ record: SHA_B });
    expect((await readWindowState(c.db, c.project.id))?.open?.halfMade).toBeUndefined();

    const wf = await c.newTicket("Restart workflow fix after skipped run", [".github/workflows/ci.yml"]);
    const docs = await c.newTicket("Restart docs record after skipped run", ["CHANGELOG.md"], docsRecordPatch(SHA_B, "d".repeat(40)));
    expect((await c.req("POST", `/api/tickets/${wf.id}/review`, { verdict: "approved" })).json()).toMatchObject({ outcome: "held" });
    expect((await c.req("POST", `/api/tickets/${docs.id}/review`, { verdict: "approved" })).json()).toMatchObject({ outcome: "held" });
    expect(await c.openHolds(wf.id)).toHaveLength(1);
    expect(await c.openHolds(docs.id)).toHaveLength(1);

    // Restart: a fresh service and fresh database reads carry no in-memory state.
    const svcAfterRestart = releaseWindowService(c.db, { gitHosts, gitToken: async () => "token-for-test", onClosed: () => c.built.review.releaseHolds(), now: () => clock });
    expect(await svcAfterRestart.run(c.project.id)).toMatchObject({ closed: 0 });
    expect((await readWindowState(c.db, c.project.id))?.open).toMatchObject({ record: SHA_B });
    expect((await readWindowState(c.db, c.project.id))?.open?.halfMade).toBeUndefined();
    expect(await c.openHolds(wf.id)).toHaveLength(1);
    expect(await c.openHolds(docs.id)).toHaveLength(1);
    expect((await mergeHolds(c.db, wf.id)).map((h) => h.kind)).toContain("release_window");
    expect((await mergeHolds(c.db, docs.id)).map((h) => h.kind)).toContain("release_window");

    // A later real release closes the window and lets both held tickets merge.
    host.runs = [...host.runs, runAt(14, -5, "completed", "success", -2)];
    host.jobs.set(14, releaseRanJobs);
    clock = mins(0);
    expect(await svcAfterRestart.run(c.project.id)).toMatchObject({ closed: 1 });
    expect((await readWindowState(c.db, c.project.id))?.open).toBeNull();
    expect(await c.openHolds(wf.id)).toEqual([]);
    expect(await c.openHolds(docs.id)).toEqual([]);
  });

  // BOS-3955: the same earlier hold rules at 1, 3 and 5 check slots, for both held surfaces (workflow files and the
  // docs-check line), so concurrency changes nothing about when the release window holds or releases a merge.
  for (const slots of [1, 3, 5]) {
    it(`BOS-3955: at ${slots} check slot(s), the open window holds workflow and docs-record changes and releases them on close`, async () => {
      const c = await setup();
      const put = await c.req("PUT", "/api/settings/check-queue", { mode: "server", slots });
      expect(put.statusCode).toBeLessThan(300);
      await c.openWindow();
      const wf = await c.newTicket(`Workflow change at ${slots}`, [".github/workflows/ci.yml"]);
      const docs = await c.newTicket(`Docs record at ${slots}`, ["CHANGELOG.md"], docsRecordPatch(SHA_B, "d".repeat(40)));
      expect((await mergeHolds(c.db, wf.id)).map((h) => h.kind)).toEqual(["release_window"]);
      expect((await c.req("POST", `/api/tickets/${wf.id}/review`, { verdict: "approved" })).json()).toMatchObject({ outcome: "held" });
      expect((await c.req("POST", `/api/tickets/${docs.id}/review`, { verdict: "approved" })).json()).toMatchObject({ outcome: "held" });
      expect((await mergeHolds(c.db, docs.id)).map((h) => h.kind)).toEqual(expect.arrayContaining(["hold", "release_window"]));
      expect(await c.openHolds(wf.id)).toHaveLength(1);
      expect(await c.openHolds(docs.id)).toHaveLength(1);

      await c.closeWindow();
      expect(await mergeHolds(c.db, wf.id)).toEqual([expect.objectContaining({ kind: "hold" })]);
      expect(await mergeHolds(c.db, docs.id)).toEqual([expect.objectContaining({ kind: "hold" })]);
      const released = await c.built.review.releaseHolds();
      expect(released).toEqual(expect.arrayContaining([wf.id, docs.id]));
      await c.passGate(wf.id);
      await c.passGate(docs.id);
      expect(await c.waitFor(async () => (await c.landing(wf.id))?.state === "finished" && (await c.landing(docs.id))?.state === "finished")).toBe(true);
      expect(c.state.finishes).toBe(2);
    });
  }
});
