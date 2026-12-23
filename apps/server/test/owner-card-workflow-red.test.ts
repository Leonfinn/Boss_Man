// R88 (BOS-4205): an owner card that sends the owner to a GitHub workflow is refused while the main-CI watcher holds an
// open failure ticket for that workflow and no run of it has passed since. Cause (BOS-4137 cock-up, 11 Dec): the owner
// was sent to press Release while BOS-4143 held Release's failing signing step open, and the press failed at that step.
// The watcher here is the real one (main-ci.ts) on a fake GitHub, so "open" and "green since" are what it records.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { projects, tickets } from "../src/db/schema.js";
import { checkAsk } from "../src/services/decisions.js";
import { mainCiService } from "../src/services/main-ci.js";
import { openWorkflowReds } from "../src/services/ci-red-cards.js";
import { workflowRedFindings, type WorkflowRed } from "../src/services/workflow-red-lint.js";
import { SCREEN_DIFFERENT_OPTION } from "../src/services/steps.js";
import type { WorkflowJob, WorkflowRun } from "../src/services/git-hosts.js";

const sha = (c: string) => c.repeat(40);
const RELEASE = ".github/workflows/release.yml";
const run = (id: number, conclusion: string, head: string): WorkflowRun => ({
  id,
  attempt: 1,
  name: "Release",
  event: "workflow_dispatch",
  status: "completed",
  conclusion,
  headSha: head,
  headMessage: "Merge something",
  path: RELEASE,
  url: `https://github.com/leon/site/actions/runs/${id}`,
  createdAt: "2026-12-11T10:00:00Z",
  updatedAt: `2026-12-11T10:${String(id % 60).padStart(2, "0")}:00Z`,
});
const job = (failing: boolean): WorkflowJob => ({
  id: 901,
  name: "release",
  status: "completed",
  conclusion: failing ? "failure" : "success",
  url: "https://github.com/leon/site/actions/jobs/901",
  steps: [
    { number: 1, name: "Set up", status: "completed", conclusion: "success" },
    { number: 2, name: "Sign release.json", status: "completed", conclusion: failing ? "failure" : "success" },
  ],
});

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "POST", url: string, payload: unknown) => built.app.inject({ method, url, headers: { cookie }, payload: payload as object });
  const { company } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Site" })).json() as { id: string };
  await db.update(projects).set({ repoUrl: "https://github.com/leon/site.git", gitHost: "github", gitApiBase: "https://api.github.com" }).where(eq(projects.id, project.id));
  const gh = { runs: [] as WorkflowRun[], jobs: {} as Record<number, WorkflowJob[]> };
  const service = mainCiService(db, {
    gitHosts: {
      workflowRuns: async (_c: unknown, _t: unknown, _b: string, limit = 30, page = 1) => gh.runs.slice((page - 1) * limit, page * limit),
      quietWorkflowRuns: async () => [],
      runJobs: async (_c: unknown, _t: unknown, id: number) => gh.jobs[id] ?? [],
      jobLog: async () => "Error: signing log refused the upload, giving up after 4 attempt(s)",
      commitAnnotations: async () => [],
      jobAnnotations: async () => [],
      treePaths: async () => [RELEASE],
    } as never,
    gitToken: async () => "tok",
    createTicket: (projectId, input) => built.work.createTicket(projectId, input),
  });
  const failing = async (id: number) => {
    gh.runs.unshift(run(id, "failure", sha("a")));
    gh.jobs[id] = [job(true)];
    await service.run();
  };
  const passing = async (id: number) => {
    gh.runs.unshift(run(id, "success", sha("b")));
    gh.jobs[id] = [job(false)];
    await service.run();
  };
  const redTicket = async () => (await db.select().from(tickets).where(eq(tickets.projectId, project.id))).find((t) => t.title.startsWith("Main's CI is failing"))!;
  return { ...built, db, close, company, project, failing, passing, redTicket };
}

const DOC = "https://docs.github.com/en/actions/managing-workflow-runs-and-deployments/managing-workflow-runs/manually-running-a-workflow";
/** A card that passes every other check, so R88 is the only thing that can refuse it. */
const card = (step: string) => ({
  triedFirst: "Agents can't start this workflow: the repo's token has no permission to dispatch it.",
  question: "Press Release for the beta?",
  why: "The beta goes out with the fixes from this week.",
  minutes: 2,
  ownerMustDo: true,
  options: ["Done", SCREEN_DIFFERENT_OPTION],
  steps: [step],
});
const LINKED = `Open https://github.com/leon/site/actions/workflows/release.yml (not seen: ${DOC}, 2026-12-10; not yet confirmed). You should see "leon/site" at the top of the page.`;
/** R19d (BOS-4557): the date the quoted words were seen, from the clock (checkAsk reads the real clock here). */
const OPENED = new Date().toISOString().slice(0, 10);
const NAMED = `On GitHub, open the Actions tab of "leon/site" and choose Release on the left (opened ${OPENED}, shows "Actions" and "Release") (not seen: ${DOC}, 2026-12-10; not yet confirmed). You should see "leon/site" at the top of the page.`;

describe("R88: owner cards and open GitHub workflow failures (BOS-4205)", () => {
  it("both cards pass when nothing is failing (so R88 is the only refusal below)", async () => {
    ctx = await setup();
    expect(await openWorkflowReds(ctx.db, ctx.company.id, [LINKED])).toBeUndefined();
    expect(checkAsk(card(LINKED)).error).toBeNull();
    expect(checkAsk(card(NAMED)).error).toBeNull();
  });

  it("refuses a card that links or names a workflow with an open failure ticket, naming the ticket and the failing step", async () => {
    ctx = await setup();
    await ctx.failing(11);
    const red = await ctx.redTicket();
    const reds = await openWorkflowReds(ctx.db, ctx.company.id, [LINKED]);
    expect(reds).toHaveLength(1);
    expect(reds![0]!.path).toBe(RELEASE); // the watcher now records the workflow's file
    for (const step of [LINKED, NAMED]) {
      const ask = checkAsk({ ...card(step), workflowReds: reds });
      expect(ask.error).toContain('sends the owner to the GitHub workflow "Release"');
      expect(checkAsk({ ...card(step), workflowReds: reds, byCeo: true }).error).toContain("optionally the rule: R88"); // the CEO is told which rule to override
      expect(ask.error).toContain(`-${red.number} "${red.title}"`); // the ticket's reference, then its title
      expect(ask.error).toContain("release → Sign release.json");
    }
  });

  it("lets the card through once a run of that workflow passes, or once the failure ticket is closed", async () => {
    ctx = await setup();
    await ctx.failing(11);
    await ctx.passing(12);
    expect(await openWorkflowReds(ctx.db, ctx.company.id, [LINKED])).toBeUndefined();
    expect(checkAsk({ ...card(LINKED), workflowReds: await openWorkflowReds(ctx.db, ctx.company.id, [LINKED]) }).error).toBeNull();

    await ctx.close();
    await ctx.app.close();
    ctx = await setup();
    await ctx.failing(21);
    const red = await ctx.redTicket();
    expect(await openWorkflowReds(ctx.db, ctx.company.id, [LINKED])).toHaveLength(1);
    await ctx.db.update(tickets).set({ systemState: "done" }).where(eq(tickets.id, red.id));
    expect(await openWorkflowReds(ctx.db, ctx.company.id, [LINKED])).toBeUndefined();
  });

  it("a CEO lintOverride with a reason lets it through, and the reason is kept for the owner's card", async () => {
    ctx = await setup();
    await ctx.failing(11);
    const reds = await openWorkflowReds(ctx.db, ctx.company.id, [LINKED]);
    const reason = "May fail at signing: the signing log is still refusing uploads for us.";
    expect(checkAsk({ ...card(LINKED), workflowReds: reds, lintOverride: [{ steps: [1], rules: ["R88"], reason }] }).error).toContain("Only the CEO");
    const ask = checkAsk({ ...card(LINKED), workflowReds: reds, byCeo: true, lintOverride: [{ steps: [1], rules: ["R88"], reason }] });
    expect(ask.error).toBeNull();
    expect(ask.lint?.override?.reason).toBe(reason);
    expect(ask.lint?.override?.findings.map((f) => f.rule)).toEqual(["R88"]);
  });
});

describe("workflowRedFindings: which steps send the owner to the workflow", () => {
  const red: WorkflowRed = { ref: "BOS-9", title: "Main's CI is failing: Release / release / Sign", workflow: "Release", path: RELEASE, job: "release", step: "Sign", repo: { owner: "leon", repo: "site" } };
  const hits = (step: string, r: WorkflowRed = red) => workflowRedFindings([step], [r]).length;

  it("matches the workflow file link, the repo path and the name in a GitHub step", () => {
    expect(hits("Open https://github.com/leon/site/actions/workflows/release.yml and press Run workflow.")).toBe(1);
    expect(hits("Check .github/workflows/release.yml on GitHub.")).toBe(1);
    expect(hits("On GitHub, open Actions → Release and press Run workflow.")).toBe(1);
    expect(hits("On GitHub, run the release workflow.")).toBe(1);
  });

  it("leaves other repos, other workflows and a passing mention of the word alone", () => {
    expect(hits("Open https://github.com/someone/else/actions/workflows/release.yml.")).toBe(0);
    expect(hits("Open https://github.com/leon/site/actions/workflows/ci.yml.")).toBe(0);
    expect(hits("On GitHub, read the release notes.")).toBe(0);
    expect(hits("Press Release in Settings → Updates.")).toBe(0); // not a GitHub step
  });

  it("an older entry with no recorded file is matched by the workflow's name", () => {
    expect(hits("Open https://github.com/leon/site/actions/workflows/publish-images.yml.", { ...red, workflow: "Publish images", path: null })).toBe(1);
  });
});
