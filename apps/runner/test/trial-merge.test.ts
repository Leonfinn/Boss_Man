// BOS-4470: the read-only trial merge that replaces the same-files hold's file-name rule. `trialMerge` tries each held
// branch on main with each approved branch ahead merged first, on a real bare origin and clone copies: edits to
// different lines of one file are clean, the same line changed on both sides is a real clash naming the file, a clash
// the held branch has with main alone is not blamed on the one ahead, and migration bookkeeping never counts.
// It moves no ref, pushes nothing and fetches at most once per pass.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TRIAL_MERGE_BATCH } from "@boss-man/shared";
import { retryRemoveFolder } from "../src/retry-remove-folder.js";
import { Workspaces } from "../src/workspace.js";

const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: ENV }).trim();

const dirs: string[] = [];
const tmp = (prefix: string) => {
  const d = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};
afterEach(async () => {
  for (const d of dirs.splice(0)) await retryRemoveFolder(d);
});

const project = "11111111-1111-4111-8111-111111111111";
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const id = (n: number) => `${n.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`;
const br = (ticketId: string) => ({ ticketId, branch: `bossman/${ticketId}` });

const TEN = "1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n";
const line = (n: number, text: string) => TEN.replace(`${n}\n`, `${text}\n`);

/** A bare origin seeded with `files`, and a workspace with a clone per ticket. */
async function origin(files: Record<string, string>) {
  const bare = tmp("bm-origin-");
  git(bare, "init", "-q", "--bare", "-b", "main");
  const seed = tmp("bm-seed-");
  git(seed, "clone", "-q", bare, ".");
  const put = (dir: string, name: string, content: string) => {
    mkdirSync(path.join(dir, path.dirname(name)), { recursive: true });
    writeFileSync(path.join(dir, name), content);
  };
  for (const [name, content] of Object.entries(files)) put(seed, name, content);
  git(seed, "add", ".");
  git(seed, "commit", "-qm", "init");
  git(seed, "push", "-q", "origin", "HEAD:main");
  const ws = new Workspaces(tmp("bm-ws-root-"));
  const ensure = (ticketId: string) => ws.ensure({ projectId: project, ticketId, repoUrl: bare, baseRef: "main" });
  /** The ticket's copy commits `changes` and its branch is synced to the shared repo, as at a turn's end. */
  const commit = async (ticketId: string, changes: Record<string, string>) => {
    const w = await ensure(ticketId);
    for (const [name, content] of Object.entries(changes)) put(w.path, name, content);
    git(w.path, "add", ".");
    git(w.path, "commit", "-qm", `work of ${ticketId}`);
    await ws.checkpoint({ projectId: project, ticketId }, "after a turn");
  };
  /** Main moves on by itself (another merge), seen by the runner at its next fetch. */
  const mainMoves = (changes: Record<string, string>) => {
    git(seed, "pull", "-q", "origin", "main");
    for (const [name, content] of Object.entries(changes)) put(seed, name, content);
    git(seed, "add", ".");
    git(seed, "commit", "-qm", "main moves");
    git(seed, "push", "-q", "origin", "HEAD:main");
  };
  const refs = () => ({ bare: git(bare, "for-each-ref"), shared: git(ws.repoDir(project), "for-each-ref", "refs/heads", "refs/remotes", "refs/tags") });
  return { ws, bare, ensure, commit, mainMoves, refs };
}

describe("trial merge on the runner (BOS-4470)", () => {
  it("two tickets changing different lines of one file: clean, so nothing is held, and both then really merge", async () => {
    const o = await origin({ "src/app.ts": TEN });
    await o.commit(A, { "src/app.ts": line(1, "TOP-BY-A") });
    await o.commit(B, { "src/app.ts": line(10, "BOTTOM-BY-B") });
    const r = await o.ws.trialMerge(project, "main", [{ ticketId: B, ahead: [br(A)] }], true);
    expect(r.done).toBe(true);
    expect(r.items[0]).toMatchObject({ ticketId: B, mainClash: [], ahead: [{ ticketId: A, result: "clean", files: [] }] });
    expect(r.items[0]!.head).toMatch(/^[0-9a-f]{40}$/);
    // The trial's "clean" is what the real merges do: A lands on main, then B on top of it, and both edits are there.
    const main = tmp("bm-main-");
    git(main, "clone", "-q", o.bare, ".");
    for (const t of [A, B]) {
      git(main, "fetch", "-q", o.ws.repoDir(project), `refs/heads/bossman/${t}`);
      git(main, "merge", "-q", "--no-ff", "-m", `Merge ${t}`, "FETCH_HEAD");
    }
    expect(readFileSync(path.join(main, "src/app.ts"), "utf8")).toBe("TOP-BY-A\n2\n3\n4\n5\n6\n7\n8\n9\nBOTTOM-BY-B\n");
  });

  it("the same line changed on both sides: a real clash that names the file", async () => {
    const o = await origin({ "apps/server/src/services/sweeps.ts": TEN, "other.ts": "x\n" });
    await o.commit(A, { "apps/server/src/services/sweeps.ts": line(5, "OPTIONS-BY-A") });
    await o.commit(B, { "apps/server/src/services/sweeps.ts": line(5, "OPTIONS-BY-B"), "other.ts": "y\n" });
    const r = await o.ws.trialMerge(project, "main", [{ ticketId: B, ahead: [br(A)] }], true);
    expect(r.items[0]!.ahead).toEqual([{ ticketId: A, result: "clash", files: ["apps/server/src/services/sweeps.ts"] }]);
  });

  it("a clash the held branch has with main alone is not blamed on the ticket ahead", async () => {
    const o = await origin({ "src/app.ts": TEN });
    await o.ensure(A);
    await o.ensure(B);
    // Main changes line 5 after both branched; A and B change it too, so each clashes with main by itself.
    o.mainMoves({ "src/app.ts": line(5, "FIVE-ON-MAIN") });
    await o.commit(A, { "src/app.ts": line(5, "FIVE-BY-A") });
    await o.commit(B, { "src/app.ts": line(5, "FIVE-BY-B") });
    // The runner's last fetch is treated as old, so this pass sees main's move.
    (o.ws as unknown as { lastFetchAt: Map<string, number> }).lastFetchAt.clear();
    const r = await o.ws.trialMerge(project, "main", [{ ticketId: B, ahead: [br(A)] }], true);
    expect(r.fetched).toBe(true);
    expect(r.items[0]!.mainClash).toEqual(["src/app.ts"]);
    // B must catch up with main whoever is ahead: A is not what holds it.
    expect(r.items[0]!.ahead).toEqual([{ ticketId: A, result: "clean", files: [] }]);
  });

  it("a clash only in migration bookkeeping (drizzle/meta) is ignored: the merge gate renumbers it", async () => {
    const journal = '{\n  "entries": [\n    { "idx": 0 }\n  ]\n}\n';
    const o = await origin({ "apps/server/drizzle/meta/_journal.json": journal });
    await o.commit(A, { "apps/server/drizzle/meta/_journal.json": journal.replace("{ \"idx\": 0 }", '{ "idx": 0 },\n    { "idx": 1, "tag": "0001_a" }'), "apps/server/drizzle/0001_a.sql": "a;\n" });
    await o.commit(B, { "apps/server/drizzle/meta/_journal.json": journal.replace("{ \"idx\": 0 }", '{ "idx": 0 },\n    { "idx": 1, "tag": "0001_b" }'), "apps/server/drizzle/0001_b.sql": "b;\n" });
    const r = await o.ws.trialMerge(project, "main", [{ ticketId: B, ahead: [br(A)] }], true);
    expect(r.items[0]!.ahead).toEqual([{ ticketId: A, result: "clean", files: [] }]);
  });

  it("a branch that can't be read is unreadable, never clean", async () => {
    const o = await origin({ "src/app.ts": TEN });
    await o.commit(B, { "src/app.ts": line(10, "BY-B") });
    const ghost = id(999);
    const r = await o.ws.trialMerge(project, "main", [{ ticketId: B, ahead: [br(ghost)] }, { ticketId: id(998), ahead: [br(B)] }], true);
    expect(r.items[0]!.ahead).toEqual([{ ticketId: ghost, result: "unreadable", files: [] }]);
    // A held ticket with no branch here has no head: the server reads that as no answer.
    expect(r.items[1]).toEqual({ ticketId: id(998), head: null, mainClash: [], ahead: [] });
  });

  it("a 12-ticket pass in 3 batches: 0 pushes, at most 1 fetch, and no ref moves", async () => {
    const o = await origin({ "src/app.ts": TEN, ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`src/f${i}.ts`, TEN])) });
    const tickets = Array.from({ length: 12 }, (_, i) => id(i + 1));
    for (const [i, t] of tickets.entries()) await o.commit(t, { [`src/f${i}.ts`]: line(5, `BY-${i}`) });
    // A and B both change line 5 of the shared file: every held ticket is tried against them.
    await o.commit(A, { "src/app.ts": line(5, "BY-A") });
    const before = o.refs();
    const internals = o.ws as unknown as { fetchOrigin: unknown; pushOrigin: unknown; lastFetchAt: Map<string, number> };
    // The last fetch is old (the copies' set-up fetched just now): the pass's first batch must fetch once.
    internals.lastFetchAt.clear();
    const fetches = vi.spyOn(internals as never, "fetchOrigin" as never);
    const pushes = vi.spyOn(internals as never, "pushOrigin" as never);
    let fetchedCalls = 0;
    const answered: string[] = [];
    for (let i = 0; i < tickets.length; i += TRIAL_MERGE_BATCH) {
      const batch = tickets.slice(i, i + TRIAL_MERGE_BATCH).map((t) => ({ ticketId: t, ahead: [br(A)] }));
      // The server asks for a fetch on the pass's first batch only.
      const r = await o.ws.trialMerge(project, "main", batch, i === 0);
      expect(r.done).toBe(true);
      if (r.fetched) fetchedCalls++;
      for (const it of r.items) {
        expect(it.ahead).toEqual([{ ticketId: A, result: "clean", files: [] }]);
        answered.push(it.ticketId);
      }
    }
    expect(answered).toEqual(tickets);
    expect(fetches).toHaveBeenCalledTimes(1);
    expect(fetchedCalls).toBe(1);
    expect(pushes).not.toHaveBeenCalled();
    // Nothing moved on the remote or in the shared repo: the trial commits are unreferenced.
    expect(o.refs()).toEqual(before);
    // A second pass straight after doesn't fetch again: the repo's last fetch is fresh.
    const again = await o.ws.trialMerge(project, "main", [{ ticketId: tickets[0]!, ahead: [br(A)] }], true);
    expect(again.fetched).toBe(false);
    expect(fetches).toHaveBeenCalledTimes(1);
  });

  it("a remote that doesn't answer: the trial still answers from the copy here, and the next batches don't try the fetch again", async () => {
    const o = await origin({ "src/app.ts": TEN });
    await o.commit(A, { "src/app.ts": line(5, "BY-A") });
    await o.commit(B, { "src/app.ts": line(5, "BY-B") });
    const internals = o.ws as unknown as { fetchOrigin: unknown; lastFetchAt: Map<string, number> };
    internals.lastFetchAt.clear();
    const fetches = vi.spyOn(internals as never, "fetchOrigin" as never);
    renameSync(o.bare, `${o.bare}-gone`);
    dirs.push(`${o.bare}-gone`);
    for (let i = 0; i < 3; i++) {
      const r = await o.ws.trialMerge(project, "main", [{ ticketId: B, ahead: [br(A)] }], true);
      expect(r.fetched).toBe(false);
      expect(r.items[0]!.ahead).toEqual([{ ticketId: A, result: "clash", files: ["src/app.ts"] }]);
    }
    expect(fetches).toHaveBeenCalledTimes(1);
  });

  it("stops after its time budget with done: false, and the next call finishes the rest", async () => {
    const o = await origin({ "src/app.ts": TEN });
    const tickets = [id(1), id(2), id(3)];
    for (const [i, t] of tickets.entries()) await o.commit(t, { [`src/g${i}.ts`]: "x\n" });
    // No time at all: each call still finishes one item, so every call makes progress.
    o.ws.trialBudgetMs = 0;
    const items = tickets.map((t) => ({ ticketId: t, ahead: [] }));
    const first = await o.ws.trialMerge(project, "main", items, false);
    expect(first).toMatchObject({ done: false });
    expect(first.items.map((i) => i.ticketId)).toEqual([tickets[0]]);
    o.ws.trialBudgetMs = 60_000;
    const rest = await o.ws.trialMerge(project, "main", items.slice(first.items.length), false);
    expect(rest.done).toBe(true);
    expect(rest.items.map((i) => i.ticketId)).toEqual(tickets.slice(1));
  });
});
