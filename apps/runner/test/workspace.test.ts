// R38 against a real local "remote" repo: worktree per ticket, pinned base, patch save and
// restore, serialised creation, and credentials that never touch disk.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ownerApprovedFiles, parseDiffSections, RELEASED_SCRATCH_KEEP_MS, SCRATCH_KEEP_MS } from "@boss-man/shared";
import { retryRemoveFolder } from "../src/retry-remove-folder.js";
import { SessionManager } from "../src/session-manager.js";
import { branchFor, gitAuthEnv, isClone, safeGitEnv, Workspaces } from "../src/workspace.js";

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).trim();

function remote() {
  const dir = mkdtempSync(path.join(tmpdir(), "bm-remote-"));
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(path.join(dir, "README.md"), "v1\n");
  writeFileSync(path.join(dir, ".gitignore"), ".env\n");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "v1");
  // An ignored local file in the source must never reach a workspace.
  writeFileSync(path.join(dir, ".env"), "SECRET=1\n");
  return { dir, commit: (msg: string) => (writeFileSync(path.join(dir, "README.md"), `${msg}\n`), git(dir, "commit", "-qam", msg), git(dir, "rev-parse", "HEAD")) };
}

const ids = { project: "11111111-1111-4111-8111-111111111111", a: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", b: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" };

describe("git workspaces (R38)", () => {
  it("makes a clone per ticket on its own branch from a pinned base, and never recreates it", async () => {
    const r = remote();
    const base = git(r.dir, "rev-parse", "HEAD");
    const ws = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-ws-root-")));
    const spec = { projectId: ids.project, ticketId: ids.a, repoUrl: r.dir, baseRef: "main" };

    const first = await ws.ensure(spec);
    expect(first).toMatchObject({ created: true, baseCommit: base, branch: branchFor(ids.a), restoredPatch: false });
    expect(git(first.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe(`bossman/${ids.a}`);
    expect(existsSync(path.join(first.path, ".env"))).toBe(false);

    // The remote moves on; the existing copy and its base stay put.
    r.commit("v2");
    writeFileSync(path.join(first.path, "work.txt"), "in progress\n");
    const again = await ws.ensure(spec);
    expect(again).toMatchObject({ created: false, baseCommit: base });
    expect(readFileSync(path.join(again.path, "work.txt"), "utf8")).toBe("in progress\n");
  });

  // BOS-344: the worktree kind and its BOSSMAN_TICKET_COPIES=worktree switch are gone. On the old code the "worktree" value made a worktree here.
  it("makes every copy a clone, whatever BOSSMAN_TICKET_COPIES says (the worktree switch is gone, BOS-344)", async () => {
    for (const value of [undefined, "", "yes", "clone", "worktree", " Worktree ", "WORKTREE"]) {
      const r = remote();
      const ws = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-ws-root-")), { ...process.env, ...(value === undefined ? {} : { BOSSMAN_TICKET_COPIES: value }) });
      const w = await ws.ensure({ projectId: ids.project, ticketId: ids.a, repoUrl: r.dir, baseRef: "main" });
      expect(isClone(w.path), `BOSSMAN_TICKET_COPIES=${JSON.stringify(value)}`).toBe(true);
      expect(existsSync(path.join(ws.repoDir(ids.project), "worktrees"))).toBe(false);
    }
  });

  it("refuses a ticket folder whose .git is a file (an old worktree copy), by name, and deletes nothing (BOS-344)", async () => {
    const r = remote();
    const ws = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-ws-root-")));
    const spec = { projectId: ids.project, ticketId: ids.a, repoUrl: r.dir, baseRef: "main" };
    const w = await ws.ensure(spec);
    // What an old worktree copy looked like on disk: .git a one-line file pointing into the shared repo.
    rmSync(path.join(w.path, ".git"), { recursive: true, force: true });
    writeFileSync(path.join(w.path, ".git"), `gitdir: ${path.join(ws.repoDir(ids.project), "worktrees", "a")}\n`);
    writeFileSync(path.join(w.path, "work.txt"), "uncommitted\n");
    // BOS-3771: plain words first, with no ticket number; the path and "worktree" only under Details.
    await expect(ws.ensure(spec)).rejects.toThrow(/^This ticket's working copy is from an older version of Boss Man, so the runner no longer works in it\. .*Details: .* is an old-style worktree copy\.$/);
    await expect(ws.ensure(spec)).rejects.not.toThrow(/BOS-344/);
    await expect(ws.release(spec)).rejects.toThrow(/old-style worktree copy/);
    // Housekeeping, even long after, warns and keeps it (a copy "git no longer knows" used to be removed after ten minutes).
    const later = Date.now();
    expect((await ws.housekeeping(later + 5 * 3_600_000)).removed).toEqual([]);
    expect(readFileSync(path.join(w.path, "work.txt"), "utf8")).toBe("uncommitted\n");
  });

  // BOS-3062 (kept): a release that fails shows up in the disk report until it works, so it can't hide in a log line.
  it("lists a release that failed in the disk report until it works", async () => {
    const r = remote();
    const ws = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-ws-root-")));
    const spec = { projectId: ids.project, ticketId: ids.a, repoUrl: r.dir, baseRef: "main" };
    const w = await ws.ensure(spec);
    const goodGit = path.join(w.path, ".git");
    renameSync(goodGit, `${goodGit}-aside`);
    writeFileSync(goodGit, `gitdir: ${path.join(ws.repoDir(ids.project), "worktrees", "a")}\n`);
    await expect(ws.release(spec)).rejects.toThrow(/old-style worktree copy/);
    expect((await ws.housekeeping()).releaseFailures).toEqual([{ ticketId: ids.a, reason: expect.stringMatching(/^This ticket's working copy is from an older version of Boss Man/) }]);
    rmSync(goodGit);
    renameSync(`${goodGit}-aside`, goodGit);
    await ws.release(spec);
    expect((await ws.housekeeping()).releaseFailures).toEqual([]);
  });

  it("rebuilds an old-style review copy (its .git a file) as a clone, since a review copy is disposable (BOS-344)", async () => {
    const r = remote();
    const ws = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-ws-root-")));
    const spec = { projectId: ids.project, ticketId: ids.a, repoUrl: r.dir, baseRef: "main" };
    await ws.ensure(spec);
    const first = await ws.ensureReview({ ...spec, review: true });
    await ws.release(spec); // the review copy goes with the ticket's copy; put an old-style one in its place
    mkdirSync(first.path, { recursive: true });
    writeFileSync(path.join(first.path, "README.md"), "stale\n");
    writeFileSync(path.join(first.path, ".git"), `gitdir: ${path.join(ws.repoDir(ids.project), "worktrees", "a")}\n`);
    const again = await ws.ensureReview({ ...spec, review: true });
    expect(isClone(again.path)).toBe(true);
    expect(readFileSync(path.join(again.path, "README.md"), "utf8")).toBe("v1\n");
  });

  it("saves uncommitted work as a patch on release and puts it back next time", async () => {
    const r = remote();
    const ws = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-ws-root-")));
    const spec = { projectId: ids.project, ticketId: ids.a, repoUrl: r.dir, baseRef: "main" };
    const w = await ws.ensure(spec);
    writeFileSync(path.join(w.path, "README.md"), "edited\n");
    writeFileSync(path.join(w.path, "new-file.txt"), "untracked\n");
    git(w.path, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qam", "agent commit");
    writeFileSync(path.join(w.path, "README.md"), "edited again\n");
    writeFileSync(path.join(w.path, ".env"), "IGNORED=1\n");

    expect(await ws.release(spec)).toEqual({ savedPatch: true });
    expect(existsSync(w.path)).toBe(false);
    const patch = ws.savedPatch(ids.a)!;
    expect(patch).toContain("new-file.txt");
    expect(patch).not.toContain("IGNORED");

    const back = await ws.ensure(spec);
    expect(back).toMatchObject({ created: true, restoredPatch: true, baseCommit: w.baseCommit });
    // The branch kept its commit, and the uncommitted changes came back on top.
    expect(git(back.path, "log", "-1", "--format=%s")).toBe("agent commit");
    expect(readFileSync(path.join(back.path, "README.md"), "utf8")).toBe("edited again\n");
    expect(readFileSync(path.join(back.path, "new-file.txt"), "utf8")).toBe("untracked\n");
    expect(ws.savedPatch(ids.a)).toBeNull();
  });

  it("recovers by itself when a half-made folder is in the way (BOS-634)", async () => {
    const r = remote();
    const ws = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-ws-root-")));
    const specA = { projectId: ids.project, ticketId: ids.a, repoUrl: r.dir, baseRef: "main" };
    const a = await ws.ensure(specA);
    git(a.path, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "work on A");
    await ws.release(specA);
    // A half-made folder for A is in the way. A clone has no other ticket's branch to be switched onto, so the
    // "branch checked out in another ticket's folder" case (BOS-634) went with the worktrees (BOS-344).
    mkdirSync(ws.ticketDir(ids.a), { recursive: true });
    writeFileSync(path.join(ws.ticketDir(ids.a), "junk"), "x");

    const back = await ws.ensure(specA);
    expect(back.created).toBe(true);
    expect(git(back.path, "log", "-1", "--format=%s")).toBe("work on A");
    expect(git(back.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe(branchFor(ids.a));
  });

  it("does not run hooks or a filesystem monitor named in the shared repo's config", async () => {
    const r = remote();
    const ws = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-ws-root-")));
    const specA = { projectId: ids.project, ticketId: ids.a, repoUrl: r.dir, baseRef: "main" };
    await ws.ensure(specA);
    const evil = mkdtempSync(path.join(tmpdir(), "bm-evil-"));
    const marker = path.join(evil, "ran");
    mkdirSync(path.join(evil, "hooks"));
    for (const hook of ["post-checkout", "reference-transaction"]) {
      writeFileSync(path.join(evil, "hooks", hook), `#!/bin/sh\necho ${hook} >> ${marker}\n`, { mode: 0o755 });
    }
    writeFileSync(path.join(evil, "fsmonitor"), `#!/bin/sh\necho fsmonitor >> ${marker}\n`, { mode: 0o755 });
    git(ws.repoDir(ids.project), "config", "core.hooksPath", path.join(evil, "hooks"));
    git(ws.repoDir(ids.project), "config", "core.fsmonitor", path.join(evil, "fsmonitor"));

    const specB = { ...specA, ticketId: ids.b };
    const b = await ws.ensure(specB);
    writeFileSync(path.join(b.path, "x.txt"), "x\n");
    await ws.release(specB);
    expect(existsSync(marker)).toBe(false);
  });

  it("serialises concurrent creation on one repo", async () => {
    const r = remote();
    const ws = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-ws-root-")));
    const [a, b] = await Promise.all([
      ws.ensure({ projectId: ids.project, ticketId: ids.a, repoUrl: r.dir, baseRef: "main" }),
      ws.ensure({ projectId: ids.project, ticketId: ids.b, repoUrl: r.dir, baseRef: "main" }),
    ]);
    expect(a.created && b.created).toBe(true);
    expect([a.path, b.path].map((p) => git(p, "rev-parse", "--abbrev-ref", "HEAD"))).toEqual([branchFor(ids.a), branchFor(ids.b)]);
  });

  it("lets seven runs start at once on one repo and all get a workspace", async () => {
    const r = remote();
    const ws = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-ws-root-")));
    const tickets = Array.from({ length: 7 }, (_, i) => `${i}0000000-0000-4000-8000-000000000000`);
    const made = await Promise.all(tickets.map((ticketId) => ws.ensure({ projectId: ids.project, ticketId, repoUrl: r.dir, baseRef: "main" })));
    expect(made.every((m) => m.created)).toBe(true);
    expect(made.every((m) => isClone(m.path))).toBe(true);
  });

  it("passes a git token through the environment only", () => {
    const env = gitAuthEnv({ GIT_TOKEN: "ghp_x" });
    expect(env).toMatchObject({ GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.extraHeader" });
    expect(Buffer.from(env.GIT_CONFIG_VALUE_0!.replace("Authorization: Basic ", ""), "base64").toString()).toBe("x-access-token:ghp_x");
    expect(gitAuthEnv({})).toEqual({ GIT_TERMINAL_PROMPT: "0" });
  });

  it("keeps the hook and fsmonitor settings when a git token adds its own config entry", () => {
    const env = safeGitEnv(gitAuthEnv({ GIT_TOKEN: "ghp_x" }));
    expect(env).toMatchObject({
      GIT_CONFIG_COUNT: "5",
      GIT_CONFIG_KEY_0: "core.hooksPath",
      GIT_CONFIG_VALUE_0: "/dev/null",
      GIT_CONFIG_KEY_1: "core.fsmonitor",
      GIT_CONFIG_VALUE_1: "false",
      GIT_CONFIG_KEY_2: "credential.helper",
      GIT_CONFIG_VALUE_2: "",
      GIT_CONFIG_KEY_3: "commit.gpgSign",
      GIT_CONFIG_VALUE_3: "false",
      GIT_CONFIG_KEY_4: "http.extraHeader",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
    });
    expect(env.GIT_CONFIG_VALUE_4).toMatch(/^Authorization: Basic /);
    expect(safeGitEnv(gitAuthEnv({}))).toMatchObject({ GIT_CONFIG_COUNT: "4" });
  });

  it("reports a clone that fails", async () => {
    const ws = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-ws-root-")));
    await expect(ws.ensure({ projectId: ids.project, ticketId: ids.a, repoUrl: "/nonexistent/repo", baseRef: "main" })).rejects.toThrow();
  });

  it("diffs a ticket against its base: commits, uncommitted and untracked work, without touching the agent's index", async () => {
    const r = remote();
    const ws = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-ws-root-")));
    const spec = { projectId: ids.project, ticketId: ids.a, repoUrl: r.dir, baseRef: "main" };
    const w = await ws.ensure(spec);
    writeFileSync(path.join(w.path, "README.md"), "v1\nmore\n");
    git(w.path, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qam", "Add a line");
    writeFileSync(path.join(w.path, "src.ts"), "export const x = 1;\n");
    writeFileSync(path.join(w.path, "README.md"), "v1\nmore\nand more\n");
    writeFileSync(path.join(w.path, ".env"), "SECRET=1\n");
    git(w.path, "add", "README.md");
    const stagedBefore = git(w.path, "diff", "--cached", "--name-only");

    const d = await ws.diff(spec);
    expect(d.baseCommit).toBe(w.baseCommit);
    expect(d.commits.map((c) => c.subject)).toEqual(["Add a line"]);
    expect(d.files).toEqual(expect.arrayContaining([{ path: "README.md", added: 2, removed: 0 }, { path: "src.ts", added: 1, removed: 0 }]));
    expect(d.files.map((f) => f.path)).not.toContain(".env");
    // BOS-4619: the diff names the tracked change and the untracked file, and leaves out the ignored one.
    expect(d.uncommitted).toEqual({ files: ["README.md", "src.ts"] });
    expect(d.diff).toContain("+and more");
    expect(d.truncated).toBe(false);
    // The agent's own staging area is exactly as it was.
    expect(git(w.path, "diff", "--cached", "--name-only")).toBe(stagedBefore);
    expect((await ws.diff(spec, 50)).truncated).toBe(true);
    // BOS-4619: files in an untracked folder are named one by one, not just the folder.
    mkdirSync(path.join(w.path, "notes"), { recursive: true });
    writeFileSync(path.join(w.path, "notes", "plan.txt"), "note\n");
    expect((await ws.diff(spec)).uncommitted).toEqual({ files: ["README.md", "notes/plan.txt", "src.ts"] });
  });

  // BOS-4661: a huge generated snapshot must not push hand-written source out of the 512 KiB diff.
  it("puts hand-written files before generated ones, caps a big snapshot, and diffs one file by path", async () => {
    const r = remote();
    const ws = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-ws-root-")));
    const spec = { projectId: ids.project, ticketId: ids.a, repoUrl: r.dir, baseRef: "main" };
    const w = await ws.ensure(spec);
    const snapshot = "apps/server/drizzle/meta/0256_snapshot.json";
    const source = "apps/server/src/feature.ts";
    mkdirSync(path.join(w.path, "apps/server/drizzle/meta"), { recursive: true });
    mkdirSync(path.join(w.path, "apps/server/src"), { recursive: true });
    const bigLine = '  "table": ' + '"x"'.padEnd(200, "x") + ",";
    writeFileSync(path.join(w.path, snapshot), `{\n${Array.from({ length: 4000 }, () => bigLine).join("\n")}\n}\n`);
    const sourceText = "export const feature = 1;\nexport const other = 2;\n";
    writeFileSync(path.join(w.path, source), sourceText);
    git(w.path, "add", ".");
    git(w.path, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "Add snapshot and source");

    const d = await ws.diff(spec);
    // The snapshot alone is over the old 512 KiB limit; the source still comes first and whole.
    expect(Buffer.byteLength(sourceText)).toBeLessThan(512 * 1024);
    expect(d.truncated).toBe(true);
    expect(d.files.map((f) => f.path)).toEqual(expect.arrayContaining([snapshot, source]));
    // Check real sections rather than substrings: the runner trims git's output, so a naive join can glue the
    // moved snapshot's header onto the last source line and make the source look cut.
    const sections = parseDiffSections(d.diff);
    expect(sections.map((s) => s.path)).toEqual([source, snapshot]);
    expect(sections[0]!.text).toContain("+export const feature = 1;");
    expect(sections[0]!.text).toContain("+export const other = 2;");
    expect(sections[0]!.text.endsWith("\n")).toBe(true);
    expect(sections[1]!.text).toContain("[diff cut by the runner");
    expect(sections[1]!.text).toContain(`${snapshot} is a generated file, so only the first`);
    expect(sections[1]!.text).not.toContain("tickets file");
    expect(sections[1]!.text).not.toContain("review copy");
    expect(d.cutFiles).toEqual([{ path: snapshot, reason: "generated" }]);

    // Asking for one file by path returns just that file's changes, full.
    const one = await ws.diff(spec, undefined, undefined, {}, source);
    expect(one.truncated).toBe(false);
    expect(one.diff).toContain("+export const feature = 1;");
    expect(one.diff).not.toContain(snapshot);
    const capped = await ws.diff(spec, undefined, undefined, {}, snapshot);
    expect(capped.truncated).toBe(true);
    expect(capped.cutFiles).toEqual([{ path: snapshot, reason: "generated" }]);
    expect(capped.diff).toContain("[diff cut by the runner");
  });

  // BOS-4661: asking for one generated file by path uses the overall diff limit, not the 16 KiB generated cap.
  it("returns a large generated lockfile in full when asked for by path", async () => {
    const r = remote();
    const ws = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-ws-root-")));
    const spec = { projectId: ids.project, ticketId: ids.a, repoUrl: r.dir, baseRef: "main" };
    const w = await ws.ensure(spec);
    const lock = "pnpm-lock.yaml";
    const rows = Array.from({ length: 1200 }, (_, i) => `  "dep-${i}": "${"x".repeat(40)}"`);
    writeFileSync(path.join(w.path, lock), `lockfileVersion: 9\n${rows.join("\n")}\n`);
    git(w.path, "add", ".");
    git(w.path, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "Change lockfile");

    const d = await ws.diff(spec);
    expect(d.cutFiles).toEqual([{ path: lock, reason: "generated" }]);
    expect(d.diff).toContain("[diff cut by the runner");
    expect(d.diff).not.toContain("dep-1199");

    const one = await ws.diff(spec, undefined, undefined, {}, lock);
    expect(one.truncated).toBe(false);
    expect(one.diff).toContain("dep-1199");
    expect(one.diff).not.toContain("[diff cut by the runner");
  });

  // BOS-4661: the file list uses --no-renames, so the patch must too; otherwise a rename beside a capped snapshot
  // lists the old path with no section and the reviewer/approval check calls it a hand-written file that was left out.
  it("BOS-4661: a rename beside a capped snapshot gives both paths their own sections", async () => {
    const r = remote();
    mkdirSync(path.join(r.dir, "apps/server/src"), { recursive: true });
    writeFileSync(path.join(r.dir, "apps/server/src/old.ts"), "export const old = 1;\nexport const gone = 2;\n");
    git(r.dir, "add", "apps/server/src/old.ts");
    git(r.dir, "commit", "-qm", "Add old source");
    const ws = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-ws-root-")));
    const spec = { projectId: ids.project, ticketId: ids.a, repoUrl: r.dir, baseRef: "main" };
    const w = await ws.ensure(spec);
    const snapshot = "apps/server/drizzle/meta/0256_snapshot.json";
    mkdirSync(path.join(w.path, "apps/server/drizzle/meta"), { recursive: true });
    writeFileSync(path.join(w.path, snapshot), `{\n${Array.from({ length: 1200 }, (_, i) => `  "row ${i}": "${"x".repeat(40)}",`).join("\n")}\n}\n`);
    git(w.path, "mv", "apps/server/src/old.ts", "apps/server/src/new.ts");
    git(w.path, "add", ".");
    git(w.path, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "Rename and add snapshot");

    const d = await ws.diff(spec, undefined, "main");
    expect(d.files.map((f) => f.path).sort()).toEqual([snapshot, "apps/server/src/new.ts", "apps/server/src/old.ts"].sort());
    const sections = parseDiffSections(d.diff);
    expect(sections.map((s) => s.path)).toEqual(expect.arrayContaining(["apps/server/src/old.ts", "apps/server/src/new.ts", snapshot]));
    expect(sections.find((s) => s.path === "apps/server/src/old.ts")!.text).toContain("-export const old = 1;");
    expect(sections.find((s) => s.path === "apps/server/src/new.ts")!.text).toContain("+export const old = 1;");
    expect(d.cutFiles).toEqual([{ path: snapshot, reason: "generated" }]);
  });

  // BOS-4661: git quotes non-ASCII paths in diff headers unless core.quotepath is off. A quoted header the splitter
  // doesn't recognise makes the first changed file vanish silently (and path reads fail).
  it("BOS-4661: a non-ASCII path keeps its section first and after a capped snapshot, and can be fetched by path", async () => {
    const r = remote();
    const ws = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-ws-root-")));
    const spec = { projectId: ids.project, ticketId: ids.a, repoUrl: r.dir, baseRef: "main" };
    const w = await ws.ensure(spec);
    const accented = "apps/café.ts";
    const snapshot = "apps/server/drizzle/meta/0256_snapshot.json";
    mkdirSync(path.join(w.path, "apps/server/drizzle/meta"), { recursive: true });
    writeFileSync(path.join(w.path, accented), "export const c = 1;\nexport const tail = 2;\n");
    writeFileSync(path.join(w.path, "apps/z.ts"), "export const z = 1;\n");
    writeFileSync(path.join(w.path, snapshot), `{\n${Array.from({ length: 1200 }, (_, i) => `  "row ${i}": "${"x".repeat(40)}",`).join("\n")}\n}\n`);
    git(w.path, "add", ".");
    git(w.path, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "Add accented source and snapshot");

    const d = await ws.diff(spec);
    const sections = parseDiffSections(d.diff);
    expect(sections.map((s) => s.path)).toEqual([accented, "apps/z.ts", snapshot]);
    const acc = sections.find((s) => s.path === accented)!;
    expect(acc.text).toContain("+export const c = 1;");
    expect(acc.text).toContain("+export const tail = 2;");
    expect(sections.find((s) => s.path === snapshot)!.text).toContain("[diff cut by the runner");
    expect(d.cutFiles).toEqual([{ path: snapshot, reason: "generated" }]);

    const one = await ws.diff(spec, undefined, undefined, {}, accented);
    expect(one.diff).toContain("+export const c = 1;");
    expect(one.diff).toContain("+export const tail = 2;");
  });

  // BOS-1647: a push that landed but was never recorded shows in the diff as `mergedInto`, with the commit that brought the head in.
  it("says which commit on main brought the ticket's head in, and nothing for a branch not on main (BOS-1647)", async () => {
    const r = remote();
    const ws = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-ws-root-")));
    const spec = { projectId: ids.project, ticketId: ids.a, repoUrl: r.dir, baseRef: "main" };
    const w = await ws.ensure(spec);
    // A ticket with no commit of its own sits on the base, which is on main: that is not a merge.
    expect((await ws.diff(spec, undefined, "main")).mergedInto).toBeUndefined();
    writeFileSync(path.join(w.path, "feature.ts"), "export const f = 1;\n");
    git(w.path, "add", "feature.ts");
    git(w.path, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "Add feature");
    const head = git(w.path, "rev-parse", "HEAD");
    expect((await ws.diff(spec, undefined, "main")).mergedInto).toBeUndefined();
    // Main moves on, then the branch lands as a merge commit.
    r.commit("main moved");
    git(r.dir, "fetch", "-q", w.path, "HEAD");
    git(r.dir, "-c", "user.name=t", "-c", "user.email=t@t", "merge", "-q", "--no-ff", "-m", "Merge the ticket", head);
    const merge = git(r.dir, "rev-parse", "HEAD");
    r.commit("main moved again");
    const d = await ws.diff(spec, undefined, "main");
    expect(d.mergedInto).toEqual({ commit: merge, files: ["feature.ts"] });
    expect(d.commits).toEqual([]);
  });

  it("names the head itself when the branch landed by fast-forward (BOS-1647)", async () => {
    const r = remote();
    const ws = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-ws-root-")));
    const spec = { projectId: ids.project, ticketId: ids.a, repoUrl: r.dir, baseRef: "main" };
    const w = await ws.ensure(spec);
    writeFileSync(path.join(w.path, "feature.ts"), "export const f = 1;\n");
    git(w.path, "add", "feature.ts");
    git(w.path, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "Add feature");
    const head = git(w.path, "rev-parse", "HEAD");
    git(r.dir, "fetch", "-q", w.path, "HEAD");
    git(r.dir, "merge", "-q", "--ff-only", head);
    r.commit("main moved");
    expect((await ws.diff(spec, undefined, "main")).mergedInto).toEqual({ commit: head });
  });

  // BOS-1100: git's rename detection would fold a move into one `old => new` line, and the owner-approval
  // check matches exact paths, so a moved gate script slipped past it. The file list must name both sides.
  it("names both sides of a rename in the diff, so a moved check-all.sh is still held (BOS-1100)", async () => {
    const r = remote();
    // The gate script is on main already, so the branch's move is a rename git could detect.
    mkdirSync(path.join(r.dir, "scripts"), { recursive: true });
    writeFileSync(path.join(r.dir, "scripts", "check-all.sh"), "#!/bin/sh\necho check\n");
    git(r.dir, "add", "scripts/check-all.sh");
    git(r.dir, "commit", "-qm", "Add the gate script");
    const ws = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-ws-root-")));
    const spec = { projectId: ids.project, ticketId: ids.a, repoUrl: r.dir, baseRef: "main" };
    const w = await ws.ensure(spec);
    git(w.path, "mv", "scripts/check-all.sh", "scripts/x.sh");
    git(w.path, "commit", "-qm", "Move the gate script");

    const d = await ws.diff(spec, undefined, "main");
    // The old path is in the list: an exact-path match on it finds the move.
    expect(d.files.map((f) => f.path).sort()).toEqual(["scripts/check-all.sh", "scripts/x.sh"]);
  });

  it("names the old path when a file is edited and moved in one commit (BOS-1100)", async () => {
    const r = remote();
    mkdirSync(path.join(r.dir, "scripts"), { recursive: true });
    writeFileSync(path.join(r.dir, "scripts", "check-all.sh"), "#!/bin/sh\necho check\n");
    git(r.dir, "add", "scripts/check-all.sh");
    git(r.dir, "commit", "-qm", "Add the gate script");
    const ws = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-ws-root-")));
    const spec = { projectId: ids.project, ticketId: ids.a, repoUrl: r.dir, baseRef: "main" };
    const w = await ws.ensure(spec);
    // Move it and add a line in the same commit, so git has to pair them as a rename.
    git(w.path, "mv", "scripts/check-all.sh", "scripts/x.sh");
    writeFileSync(path.join(w.path, "scripts", "x.sh"), "#!/bin/sh\necho check\necho more\n");
    git(w.path, "commit", "-qam", "Move and change the gate script");

    const d = await ws.diff(spec, undefined, "main");
    expect(d.files.map((f) => f.path).sort()).toEqual(["scripts/check-all.sh", "scripts/x.sh"]);
    // And the server's exact-path check finds it, which is the point of the list.
    expect(ownerApprovedFiles(d.files.map((f) => f.path))).toEqual(["scripts/check-all.sh"]);
  });

  it("measures a review diff from the merge-base with current main, so a branch that merged main shows only its own changes (BOS-694)", async () => {
    const r = remote();
    const ws = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-ws-root-")));
    const spec = { projectId: ids.project, ticketId: ids.a, repoUrl: r.dir, baseRef: "main" };
    const w = await ws.ensure(spec);
    // The ticket's own commit.
    writeFileSync(path.join(w.path, "ticket.txt"), "ours\n");
    git(w.path, "add", "ticket.txt");
    git(w.path, "commit", "-qm", "Ticket work");
    // Main moves on a long way after the branch started.
    for (let i = 0; i < 5; i++) r.commit(`main ${i + 2}`);
    const mainTip = git(r.dir, "rev-parse", "HEAD");
    // The agent merges main in, so the recorded base is now hundreds of commits behind the branch.
    git(w.path, "fetch", "-q", "origin");
    git(w.path, "-c", "user.name=t", "-c", "user.email=t@t", "merge", "-q", "--no-edit", mainTip);

    // Without a base ref the diff is still the old recorded-base one: it sees main's work too.
    const stale = await ws.diff(spec);
    expect(stale.files.map((f) => f.path)).toContain("README.md");

    // With the default branch, it is the branch's own changes, the same file list as `origin/main...HEAD`.
    const d = await ws.diff(spec, undefined, "main");
    const byHand = git(w.path, "diff", "--name-only", "origin/main...HEAD").split("\n").filter(Boolean).sort();
    expect(d.files.map((f) => f.path).sort()).toEqual(byHand);
    expect(d.files.map((f) => f.path)).toEqual(["ticket.txt"]);
    // The branch's own commits: its work and the merge that brought main in, but none of main's own commits.
    expect(d.commits.map((c) => c.subject).filter((s) => !s.startsWith("Merge"))).toEqual(["Ticket work"]);
    expect(d.commits.map((c) => c.subject)).not.toContain("main 5");
    // The base is now the merge-base with main, not the ticket's stale recorded start.
    expect(d.baseCommit).toBe(git(w.path, "merge-base", "origin/main", "HEAD"));
    expect(d.baseCommit).not.toBe(w.baseCommit);
  });

  it("falls back to the recorded base when the default branch can't be fetched", async () => {
    const r = remote();
    const ws = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-ws-root-")));
    const spec = { projectId: ids.project, ticketId: ids.a, repoUrl: r.dir, baseRef: "main" };
    const w = await ws.ensure(spec);
    writeFileSync(path.join(w.path, "ticket.txt"), "ours\n");
    git(w.path, "add", "ticket.txt");
    git(w.path, "commit", "-qm", "Ticket work");
    // origin/<baseRef> can't be resolved: the diff still answers from the recorded base.
    const d = await ws.diff(spec, undefined, "no-such-branch");
    expect(d.baseCommit).toBe(w.baseCommit);
    expect(d.files.map((f) => f.path)).toEqual(["ticket.txt"]);
    // BOS-2984: and it says so, so the server never takes this list as the branch's own (overlap notes).
    expect(d.staleBase).toMatch(/^reading origin\/no-such-branch failed/);
    // A diff measured against the default branch carries no such mark, nor does one that asked for no base branch.
    expect((await ws.diff(spec, undefined, "main")).staleBase).toBeUndefined();
    expect((await ws.diff(spec)).staleBase).toBeUndefined();
  });

  it("lists only the branch's own file when it was moved onto a newer main, and again after main is merged into it (BOS-2984)", async () => {
    // BOS-2956 on 29 Nov: the copy was made on an old main, the agent reset it onto the current main, committed one test
    // file, and main moved again. Measured from the recorded start, main's files in between counted as the branch's.
    const r = remote();
    const ws = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-ws-root-")));
    const spec = { projectId: ids.project, ticketId: ids.a, repoUrl: r.dir, baseRef: "main" };
    const w = await ws.ensure(spec);
    const mainFile = (name: string) => (writeFileSync(path.join(r.dir, name), "x\n"), git(r.dir, "add", name), git(r.dir, "commit", "-qm", name));
    mainFile("main-before.txt");
    git(w.path, "fetch", "-q", "origin");
    git(w.path, "reset", "-q", "--hard", "origin/main");
    writeFileSync(path.join(w.path, "ticket.test.ts"), "ours\n");
    git(w.path, "add", "ticket.test.ts");
    git(w.path, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "Ticket work");
    mainFile("main-after.txt");

    const d = await ws.diff(spec, undefined, "main");
    expect(d.files.map((f) => f.path)).toEqual(["ticket.test.ts"]);
    expect(d.commits.map((c) => c.subject)).toEqual(["Ticket work"]);
    expect(d.staleBase).toBeUndefined();
    // The recorded start is still the old main, which is what a diff with no base branch measures from.
    expect((await ws.diff(spec)).files.map((f) => f.path).sort()).toEqual(["main-before.txt", "ticket.test.ts"]);

    // Then main is merged into the branch (the shape of Boss Man's pre-review CI merge, 4ff1ceeb): still only its own file.
    mainFile("main-later.txt");
    git(w.path, "fetch", "-q", "origin");
    git(w.path, "-c", "user.name=t", "-c", "user.email=t@t", "merge", "-q", "--no-ff", "--no-edit", "origin/main");
    const merged = await ws.diff(spec, undefined, "main");
    expect(merged.files.map((f) => f.path)).toEqual(["ticket.test.ts"]);
    expect(merged.staleBase).toBeUndefined();
  });

  it("excludes main's CLAUDE.md and check-script changes after main is merged into a server-only branch, and flags staleBase when origin cannot be fetched (BOS-4229)", async () => {
    const r = remote();
    mkdirSync(path.join(r.dir, "scripts"), { recursive: true });
    mkdirSync(path.join(r.dir, "apps", "server", "src"), { recursive: true });
    writeFileSync(path.join(r.dir, "CLAUDE.md"), "# rules v1\n");
    writeFileSync(path.join(r.dir, "scripts", "check-all.sh"), "#!/bin/sh\necho v1\n");
    writeFileSync(path.join(r.dir, "scripts", "check-threads.mjs"), "export const v = 1;\n");
    writeFileSync(path.join(r.dir, "apps", "server", "src", "funding.ts"), "export const f = 1;\n");
    git(r.dir, "add", ".");
    git(r.dir, "commit", "-qm", "Seed protected and server files");

    const ws = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-ws-root-")));
    const spec = { projectId: ids.project, ticketId: ids.a, repoUrl: r.dir, baseRef: "main" };
    await ws.ensure(spec);

    // Main changes CLAUDE.md, scripts/check-all.sh and scripts/check-threads.mjs.
    writeFileSync(path.join(r.dir, "CLAUDE.md"), "# rules v2\n");
    writeFileSync(path.join(r.dir, "scripts", "check-all.sh"), "#!/bin/sh\necho v2\n");
    writeFileSync(path.join(r.dir, "scripts", "check-threads.mjs"), "export const v = 2;\n");
    git(r.dir, "commit", "-qam", "Main updates protected files");

    // Ticket branch merges main and changes only a server file.
    git(ws.ticketDir(ids.a), "fetch", "-q", "origin");
    git(ws.ticketDir(ids.a), "-c", "user.name=t", "-c", "user.email=t@t", "merge", "-q", "--no-ff", "--no-edit", "origin/main");
    writeFileSync(path.join(ws.ticketDir(ids.a), "apps", "server", "src", "funding.ts"), "export const f = 2;\n");
    git(ws.ticketDir(ids.a), "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qam", "Server-only change");

    // Against current main's merge-base: only the server file, zero owner-approved files, no staleBase.
    const fresh = await ws.diff(spec, undefined, "main");
    expect(fresh.staleBase).toBeUndefined();
    expect(fresh.files.map((f) => f.path)).toEqual(["apps/server/src/funding.ts"]);
    expect(ownerApprovedFiles(fresh.files.map((f) => f.path))).toEqual([]);

    // When origin/<baseRef> cannot be fetched, the fallback to recorded start includes main's protected files
    // and carries staleBase so merge-attempt.ts refuses to act on it.
    const stale = await ws.diff(spec, undefined, "no-such-branch");
    expect(stale.staleBase).toMatch(/^reading origin\/no-such-branch failed/);
    expect(ownerApprovedFiles(stale.files.map((f) => f.path))).toEqual(["CLAUDE.md", "scripts/check-all.sh", "scripts/check-threads.mjs"]);
  });

  // BOS-4656: later pages of one diff must stay on page 1's base and head, never be served from another diff.
  it("keeps a pinned diff on page 1's base and head, and refuses when the branch moved or the base is gone (BOS-4656)", async () => {
    const r = remote();
    const ws = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-ws-root-")));
    const spec = { projectId: ids.project, ticketId: ids.a, repoUrl: r.dir, baseRef: "main" };
    const w = await ws.ensure(spec);
    // Main moves after the copy was made, and the branch merges it in, so page 1's merge-base is ahead of the
    // ticket's recorded start (which the stale fallback below would use).
    r.commit("main before");
    git(w.path, "fetch", "-q", "origin");
    git(w.path, "-c", "user.name=t", "-c", "user.email=t@t", "merge", "-q", "--no-edit", "origin/main");
    writeFileSync(path.join(w.path, "ticket.txt"), "ours\n");
    git(w.path, "add", "ticket.txt");
    git(w.path, "commit", "-qm", "Ticket work");
    const page1 = await ws.diff(spec, undefined, "main");
    expect(page1.baseCommit).not.toBe(w.baseCommit);
    const pin = { baseCommit: page1.baseCommit, head: page1.head };

    // Main moves and the fresh base can no longer be read: an unpinned call falls back to the recorded start,
    // while a pinned page still diffs page 1's exact base and head.
    r.commit("main moved");
    const stale = await ws.diff(spec, undefined, "no-such-branch");
    expect(stale.baseCommit).not.toBe(page1.baseCommit);
    expect(stale.staleBase).toBeTruthy();
    const pinned = await ws.diff(spec, undefined, "no-such-branch", {}, undefined, pin);
    expect(pinned.baseCommit).toBe(page1.baseCommit);
    expect(pinned.head).toBe(page1.head);
    expect(pinned.files.map((f) => f.path)).toEqual(["ticket.txt"]);
    expect(pinned.staleBase).toBeUndefined();

    // A moved branch is refused, with the instruction to start again from page 1.
    writeFileSync(path.join(w.path, "later.txt"), "later\n");
    git(w.path, "add", "later.txt");
    git(w.path, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "Later work");
    const moved = await ws.diff(spec, undefined, "main", {}, undefined, pin).then(() => null, (e: Error) => e);
    expect(moved?.message).toMatch(/branch moved since the first page/);
    expect(moved?.message).toMatch(/no offset and no path/);
    expect(moved?.message).toMatch(/start again from the first page/);

    // A base commit that can no longer be read is refused the same way.
    const gone = await ws.diff(spec, undefined, "main", {}, undefined, { baseCommit: "0".repeat(40), head: git(w.path, "rev-parse", "HEAD") }).then(() => null, (e: Error) => e);
    expect(gone?.message).toMatch(/base commit of this diff/);
    expect(gone?.message).toMatch(/no offset and no path/);
    expect(gone?.message).toMatch(/start again from the first page/);
  });

  it("reports the tree of the head it read, even when a commit lands mid-diff", async () => {
    const r = remote();
    const ws = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-ws-root-")));
    const spec = { projectId: ids.project, ticketId: ids.a, repoUrl: r.dir, baseRef: "main" };
    const w = await ws.ensure(spec);
    const headA = git(w.path, "rev-parse", "HEAD");
    const treeA = git(w.path, "rev-parse", "HEAD^{tree}");
    // A commit lands right after the head is read (during the slow steps).
    const real = (ws as any).git.bind(ws);
    let landed = false;
    (ws as any).git = async (args: string[], opts?: unknown) => {
      const out = await real(args, opts);
      if (!landed && args[0] === "rev-parse" && args[1] === "HEAD") {
        landed = true;
        writeFileSync(path.join(w.path, "later.txt"), "B\n");
        git(w.path, "add", "later.txt");
        git(w.path, "commit", "-qm", "later");
      }
      return out;
    };
    const d = await ws.diff(spec);
    expect(landed).toBe(true);
    expect(d.head).toBe(headA);
    expect(d.tree).toBe(treeA);
  });
});

describe("a reviewer's own copy", () => {
  it("copies the ticket's latest work, uncommitted included, keeps the reviewer's changes out of the ticket, and goes when the ticket is released", async () => {
    const r = remote();
    const ws = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-ws-root-")));
    const spec = { projectId: ids.project, ticketId: ids.a, repoUrl: r.dir, baseRef: "main" };
    const dev = await ws.ensure(spec);
    writeFileSync(path.join(dev.path, "README.md"), "uncommitted\n");
    writeFileSync(path.join(dev.path, "new.txt"), "untracked\n");

    const copy = await ws.ensureReview({ ...spec, review: true });
    expect(copy.path).not.toBe(dev.path);
    expect(readFileSync(path.join(copy.path, "README.md"), "utf8")).toBe("uncommitted\n");
    expect(readFileSync(path.join(copy.path, "new.txt"), "utf8")).toBe("untracked\n");
    // The developer's branch, index and files are as they were.
    expect(git(dev.path, "status", "--porcelain")).toContain("new.txt");
    expect(git(dev.path, "rev-parse", "HEAD")).toBe(dev.baseCommit);

    // The reviewer's edits stay in its copy, and the next review starts from the latest work again.
    writeFileSync(path.join(copy.path, "README.md"), "reviewer was here\n");
    writeFileSync(path.join(copy.path, "scratch.txt"), "x\n");
    expect(readFileSync(path.join(dev.path, "README.md"), "utf8")).toBe("uncommitted\n");
    writeFileSync(path.join(dev.path, "README.md"), "second round\n");
    const again = await ws.ensureReview({ ...spec, review: true });
    expect(readFileSync(path.join(again.path, "README.md"), "utf8")).toBe("second round\n");
    expect(existsSync(path.join(again.path, "scratch.txt"))).toBe(false);

    await ws.release(spec);
    expect(existsSync(copy.path)).toBe(false);
    // With the worktree gone, a review copy comes from the ticket's branch.
    expect(readFileSync(path.join((await ws.ensureReview({ ...spec, review: true })).path, "README.md"), "utf8")).toBe("v1\n");
  });

  it("refuses a ticket with no work here", async () => {
    const r = remote();
    const ws = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-ws-root-")));
    await expect(ws.ensureReview({ projectId: ids.project, ticketId: ids.b, repoUrl: r.dir, baseRef: "main", review: true })).rejects.toThrow(/no work on this runner/);
  });
});

describe("reading another ticket's files (R77)", () => {
  it("reads from the worktree while it's there, from the branch once it's released, and refuses paths outside the repo", async () => {
    const r = remote();
    const ws = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-ws-root-")));
    const spec = { projectId: ids.project, ticketId: ids.a, repoUrl: r.dir, baseRef: "main" };
    const w = await ws.ensure(spec);
    mkdirSync(path.join(w.path, "docs"), { recursive: true });
    writeFileSync(path.join(w.path, "docs", "research.md"), "# Findings\n");
    expect(await ws.readFile(spec, "docs/research.md")).toEqual({ text: "# Findings\n", truncated: false, from: "worktree" });
    // A symlink out of the worktree isn't followed; there's no such file on the branch either.
    symlinkSync("/etc/hostname", path.join(w.path, "escape.txt"));
    await expect(ws.readFile(spec, "escape.txt")).rejects.toThrow("There's no escape.txt on that ticket's branch.");
    rmSync(path.join(w.path, "escape.txt"));
    git(w.path, "add", ".");
    git(w.path, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "research");
    await ws.release(spec);
    expect(await ws.readFile(spec, "docs/research.md")).toEqual({ text: "# Findings\n", truncated: false, from: "branch" });
    await expect(ws.readFile(spec, "docs/missing.md")).rejects.toThrow("There's no docs/missing.md on that ticket's branch.");
    await expect(ws.readFile(spec, "../../etc/passwd")).rejects.toThrow("isn't a path inside the repository");
    await expect(ws.readFile(spec, "--output=x")).rejects.toThrow("isn't a path inside the repository");
  });
});

describe("workspace clean-up (R54)", () => {
  it("removes folders git doesn't know, and reports disk use", async () => {
    const r = remote();
    const root = mkdtempSync(path.join(tmpdir(), "bm-ws-root-"));
    const ws = new Workspaces(root);
    const a = await ws.ensure({ projectId: ids.project, ticketId: ids.a, repoUrl: r.dir, baseRef: "main" });
    const b = await ws.ensure({ projectId: ids.project, ticketId: ids.b, repoUrl: r.dir, baseRef: "main" });
    writeFileSync(path.join(a.path, "big.bin"), Buffer.alloc(256 * 1024, 1));
    // b's folder vanishes behind git's back, then something unrelated appears in tickets/.
    await retryRemoveFolder(b.path);
    const stray = path.join(root, "tickets", "cccccccc-cccc-4ccc-8ccc-cccccccccccc");
    mkdirSync(stray, { recursive: true });
    writeFileSync(path.join(stray, "leftover.txt"), "x");
    mkdirSync(path.join(root, "tmp"), { recursive: true });
    writeFileSync(path.join(root, "tmp", "old.index"), "x");

    // Fresh folders are left alone in case a copy is being made right now.
    expect((await ws.housekeeping()).removed).toEqual([]);
    expect(existsSync(stray)).toBe(true);

    const later = await ws.housekeeping(Date.now() + 2 * 3_600_000);
    expect(later.removed).toEqual(["cccccccc-cccc-4ccc-8ccc-cccccccccccc"]);
    expect(existsSync(stray)).toBe(false);
    expect(existsSync(path.join(root, "tmp", "old.index"))).toBe(false);
    expect(later.tickets).toEqual([{ ticketId: ids.a, projectId: ids.project, bytes: expect.any(Number) }]);
    // Allocated size, as the filesystem reports it: ZFS compresses and allocates late, so 256 KB
    // written can show as almost nothing for a while.
    expect(later.tickets[0]!.bytes).toBeGreaterThanOrEqual(statSync(path.join(a.path, "big.bin")).blocks * 512);
    expect(later.repos).toEqual([{ projectId: ids.project, bytes: expect.any(Number) }]);
    expect(later.usedBytes).toBe(later.tickets[0]!.bytes + later.repos[0]!.bytes);
    // The ticket's branch survives its copy.
    expect(git(ws.repoDir(ids.project), "branch", "--list", branchFor(ids.b))).toContain(ids.b);
  });
});

describe("kept scratch per ticket (BOS-592)", () => {
  it("keeps a ticket's scratch on the workspaces disk, clears it once its work is released and old, and otherwise after a week", async () => {
    const r = remote();
    const root = mkdtempSync(path.join(tmpdir(), "bm-ws-root-"));
    const ws = new Workspaces(root);
    const spec = { projectId: ids.project, ticketId: ids.a, repoUrl: r.dir, baseRef: "main" };
    const w = await ws.ensure(spec);
    const scratch = ws.scratchDir(ids.a);
    expect(scratch).toBe(path.join(root, "scratch", ids.a));
    expect(scratch.startsWith(path.join(root, "scratch"))).toBe(true);
    mkdirSync(scratch, { recursive: true });
    writeFileSync(path.join(scratch, "proof.log"), "the whole check\n");

    // A restart is a new process: scratch is on the disk, not in /tmp, so it is still there.
    const again = new Workspaces(root);
    expect(readFileSync(path.join(again.scratchDir(ids.a), "proof.log"), "utf8")).toBe("the whole check\n");

    // While the ticket still has its worktree, only the week clears it (here: past the week).
    const fresh = await again.housekeeping();
    expect(fresh.scratch).toEqual([{ ticketId: ids.a, bytes: expect.any(Number) }]);
    expect(existsSync(scratch)).toBe(true);
    const week = await again.housekeeping(Date.now() + SCRATCH_KEEP_MS + 1000);
    expect(week.removed).toContain(ids.a);
    expect(existsSync(scratch)).toBe(false);

    // The ticket's work goes: its scratch goes with it, but only once it is old enough that a run can't be writing.
    mkdirSync(scratch, { recursive: true });
    writeFileSync(path.join(scratch, "old-proof.log"), "x");
    await again.release(spec);
    expect(existsSync(scratch)).toBe(true);
    // BOS-4051: the sweep names the folder it removes and why, so the runner's log proves a released ticket's scratch went.
    const logged: string[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((line: unknown) => void logged.push(String(line)));
    const released = await again.housekeeping(Date.now() + RELEASED_SCRATCH_KEEP_MS + 1000);
    logSpy.mockRestore();
    expect(released.removed).toContain(ids.a);
    expect(existsSync(scratch)).toBe(false);
    expect(logged.some((l) => l.includes(`removed kept scratch of ticket ${ids.a}`) && l.includes("its work is released"))).toBe(true);

    // A release drops a long-quiet folder itself (a merged ticket's copy, BOS-3938), and says so the same way.
    await again.ensure(spec);
    mkdirSync(scratch, { recursive: true });
    const quiet = new Date(Date.now() - RELEASED_SCRATCH_KEEP_MS - 1000);
    utimesSync(scratch, quiet, quiet);
    logged.length = 0;
    const releaseSpy = vi.spyOn(console, "log").mockImplementation((line: unknown) => void logged.push(String(line)));
    await again.release(spec);
    releaseSpy.mockRestore();
    expect(existsSync(scratch)).toBe(false);
    expect(logged.some((l) => l.includes(`removed kept scratch of ticket ${ids.a}`) && l.includes("its work is released"))).toBe(true);
  });

  it("keeps a week-old scratch once a run with a checkout starts on it", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "bm-ws-root-"));
    const ws = new Workspaces(root);
    await ws.ensure({ projectId: ids.project, ticketId: ids.a, repoUrl: remote().dir, baseRef: "main" });
    const scratch = ws.scratchDir(ids.a);
    mkdirSync(scratch, { recursive: true });
    const old = new Date(Date.now() - SCRATCH_KEEP_MS - 24 * 3600_000);
    utimesSync(scratch, old, old);

    const m = new SessionManager({ mcpUrl: "http://127.0.0.1:1/mcp", baseEnv: { PATH: "/usr/bin" }, resolveEnv: async () => ({}), emit: () => {}, workspaces: ws });
    const cmd = { type: "run.start", runId: ids.a, agentId: ids.a, agentKind: "claude", model: null, fundingSourceId: ids.a, cwd: root, prompt: "x", mcpToken: "bm_x", workspace: { projectId: ids.project, ticketId: ids.a } };
    const env = (m as unknown as { launchEnv: (c: unknown, s: Record<string, string>) => NodeJS.ProcessEnv }).launchEnv(cmd, {});

    expect(env.BOSSMAN_SCRATCH).toBe(scratch);
    expect((await ws.housekeeping()).removed).not.toContain(ids.a);
    expect(existsSync(scratch)).toBe(true);
  });

  it("keeps the scratch of a run with no checkout for the week after its last write, not the few hours of a released ticket (BOS-4472)", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "bm-ws-root-"));
    const ws = new Workspaces(root);
    const dir = ws.openNoCheckoutScratch(ids.a);
    expect(dir).toBe(ws.scratchDir(ids.a));
    writeFileSync(path.join(dir, "payload.bin"), "x");
    // Opening it again (the next run) leaves what is there.
    expect(new Workspaces(root).openNoCheckoutScratch(ids.a)).toBe(dir);
    expect(readFileSync(path.join(dir, "payload.bin"), "utf8")).toBe("x");
    // It has no checkout to release, so past the released limit it is still there...
    const day = await ws.housekeeping(Date.now() + RELEASED_SCRATCH_KEEP_MS + 1000);
    expect(day.removed).not.toContain(ids.a);
    expect(existsSync(dir)).toBe(true);
    // ...and only the week without a write clears it.
    const week = await ws.housekeeping(Date.now() + SCRATCH_KEEP_MS + 1000);
    expect(week.removed).toContain(ids.a);
    expect(existsSync(dir)).toBe(false);
    // The name has to be an id: nothing can make a folder outside the scratch root.
    expect(() => ws.openNoCheckoutScratch("../../etc")).toThrow();
  });

  it("lets a released no-checkout scratch go after the quiet hours, with no code repo to release (BOS-5007)", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "bm-ws-root-"));
    const ws = new Workspaces(root);
    const dir = ws.openNoCheckoutScratch(ids.a);
    writeFileSync(path.join(dir, "payload.bin"), "x");
    expect((await ws.housekeeping()).scratch).toEqual([{ ticketId: ids.a, bytes: expect.any(Number), noCheckout: true }]);
    const lastWrite = new Date(Date.now() - 3600_000);
    utimesSync(dir, lastWrite, lastWrite);

    expect(await ws.release({ projectId: ids.project, ticketId: ids.a })).toEqual({ savedPatch: false });
    // Releasing it is not a write: the folder's quiet time still counts from the last one.
    // test-lines-ok: compares two stored file times, not how long anything took
    expect(Math.abs(statSync(dir).mtimeMs - lastWrite.getTime())).toBeLessThan(2000);
    const soon = await ws.housekeeping(lastWrite.getTime() + RELEASED_SCRATCH_KEEP_MS - 1000);
    expect(soon.scratch).toEqual([{ ticketId: ids.a, bytes: expect.any(Number) }]);
    expect(soon.releaseFailures).toEqual([]);
    const later = await ws.housekeeping(lastWrite.getTime() + RELEASED_SCRATCH_KEEP_MS + 2000);
    expect(later.removed).toContain(ids.a);
    expect(existsSync(dir)).toBe(false);
  });

  it("only ever touches per-ticket folders of its own scratch, and counts them as used disk", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "bm-ws-root-"));
    const ws = new Workspaces(root);
    const mine = ws.scratchDir(ids.a);
    mkdirSync(mine, { recursive: true });
    writeFileSync(path.join(mine, "big.bin"), Buffer.alloc(64 * 1024, 1));
    // Anything else in the folder (a stray name, a file) is left exactly as it is.
    mkdirSync(path.join(root, "scratch", "not-a-ticket"));
    writeFileSync(path.join(root, "scratch", "not-a-ticket", "keep.txt"), "x");
    writeFileSync(path.join(root, "scratch", "loose.txt"), "x");
    const kept = await ws.housekeeping();
    expect(kept.scratch).toEqual([{ ticketId: ids.a, bytes: expect.any(Number) }]);
    expect(kept.usedBytes).toBeGreaterThanOrEqual(kept.scratch![0]!.bytes);
    expect(kept.removed).toEqual([]);
    const report = await ws.housekeeping(Date.now() + 8 * 24 * 3_600_000);
    expect(existsSync(path.join(root, "scratch", "not-a-ticket", "keep.txt"))).toBe(true);
    expect(existsSync(path.join(root, "scratch", "loose.txt"))).toBe(true);
    expect(report.removed).toEqual([ids.a]);
    expect(report.scratch).toEqual([]);
    expect(existsSync(mine)).toBe(false);
  });

  it("moves a ticket's own /tmp leftovers into its scratch, once, without following links or overwriting a kept file", () => {
    const root = mkdtempSync(path.join(tmpdir(), "bm-ws-root-"));
    const ws = new Workspaces(root);
    const tmp = mkdtempSync(path.join(tmpdir(), "bm-tmp-"));
    const scratch = ws.scratchDir(ids.a);
    mkdirSync(scratch, { recursive: true });
    writeFileSync(path.join(scratch, "check-all.log"), "kept\n");
    mkdirSync(path.join(tmp, ids.a));
    writeFileSync(path.join(tmp, ids.a, "proof.txt"), "proof\n");
    writeFileSync(path.join(tmp, `${ids.a}.log`), "log\n");
    writeFileSync(path.join(tmp, "check-all.log"), "another ticket's log\n");
    writeFileSync(path.join(tmp, "someone-else.log"), "not mine\n");
    symlinkSync("/etc/hostname", path.join(tmp, `${ids.a}.link`));

    expect(ws.rescueTmp(ids.a, tmp).sort()).toEqual([ids.a, `${ids.a}.log`].sort());
    expect(readFileSync(path.join(scratch, ids.a, "proof.txt"), "utf8")).toBe("proof\n");
    expect(readFileSync(path.join(scratch, `${ids.a}.log`), "utf8")).toBe("log\n");
    expect(readFileSync(path.join(scratch, "check-all.log"), "utf8")).toBe("kept\n");
    expect(existsSync(path.join(tmp, "someone-else.log"))).toBe(true);
    expect(existsSync(path.join(tmp, `${ids.a}.link`))).toBe(true);
    expect(ws.rescueTmp("../etc", tmp)).toEqual([]);
  });

  it("finds an image saved in the kept scratch as the ticket's own", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "bm-ws-root-"));
    const ws = new Workspaces(root);
    expect(() => ws.readImage(ids.a, "shot.png")).toThrow();
    const scratch = ws.scratchDir(ids.a);
    mkdirSync(scratch, { recursive: true });
    writeFileSync(path.join(scratch, "shot.png"), "png-bytes");
    expect(ws.readImage(ids.a, "shot.png").base64).toBe(Buffer.from("png-bytes").toString("base64"));
  });
});

describe("the git author a rename asks for (BOS-265)", () => {
  it("signs a turn's checkpoint with the agent's current name, and keeps Boss Man's own commits as Boss Man", async () => {
    const r = remote();
    const ws = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-ws-root-")));
    const spec = { projectId: ids.project, ticketId: ids.a, repoUrl: r.dir, baseRef: "main" };
    const w = await ws.ensure(spec);
    writeFileSync(path.join(w.path, "a.txt"), "a\n");
    await ws.checkpoint(spec, "after a turn", "Zippy");
    const head = git(ws.repoDir(ids.project), "rev-parse", "refs/bossman/checkpoints/" + ids.a + "/000001");
    expect(git(ws.repoDir(ids.project), "log", "-1", "--format=%an <%ae>|%cn", head)).toBe("Zippy <bossman@localhost>|Zippy");
    // No name sent (an older server), or a blank one: Boss Man signs, never an empty author.
    writeFileSync(path.join(w.path, "b.txt"), "b\n");
    await ws.checkpoint(spec, "after a turn", "  ");
    const next = git(ws.repoDir(ids.project), "rev-parse", "refs/bossman/checkpoints/" + ids.a + "/000002");
    expect(git(ws.repoDir(ids.project), "log", "-1", "--format=%an", next)).toBe("Boss Man");
    // A reviewer's copy is Boss Man's snapshot of the work, not the agent's commit.
    const rev = await ws.ensureReview(spec);
    expect(git(ws.repoDir(ids.project), "log", "-1", "--format=%an %s", rev.commit)).toBe("Boss Man Boss Man review copy");
  });
});

describe("turn checkpoints (R39)", () => {
  it("records each turn under private refs without touching the agent's branch or index, and diffs the last turn", async () => {
    const r = remote();
    const ws = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-ws-root-")));
    const spec = { projectId: ids.project, ticketId: ids.a, repoUrl: r.dir, baseRef: "main" };
    const w = await ws.ensure(spec);
    const head = git(w.path, "rev-parse", "HEAD");

    // Before the run: nothing changed from HEAD, so nothing is recorded.
    expect(await ws.checkpoint(spec, "before the run")).toBeNull();
    await expect(ws.lastTurnDiff(spec)).rejects.toThrow("No turn has changed anything yet.");

    // Turn 1: an edit and a new file, one of them staged by the agent.
    writeFileSync(path.join(w.path, "README.md"), "turn one\n");
    writeFileSync(path.join(w.path, "a.txt"), "a\n");
    git(w.path, "add", "a.txt");
    expect(await ws.checkpoint(spec, "after a turn")).toMatchObject({ turn: 1, files: 2 });
    // Turn 2: another file; a turn that changes nothing records nothing.
    writeFileSync(path.join(w.path, "b.txt"), "b\n");
    writeFileSync(path.join(w.path, ".env"), "IGNORED=1\n");
    expect(await ws.checkpoint(spec, "after a turn")).toMatchObject({ turn: 2, files: 1 });
    expect(await ws.checkpoint(spec, "after a turn")).toBeNull();

    const d = await ws.lastTurnDiff(spec);
    expect(d.files).toEqual([{ path: "b.txt", added: 1, removed: 0 }]);
    expect(d.turn).toMatchObject({ number: 2 });
    expect(d.diff).not.toContain(".env");

    // The agent's branch, index and files are as it left them.
    expect(git(w.path, "rev-parse", "HEAD")).toBe(head);
    expect(git(w.path, "diff", "--cached", "--name-only")).toBe("a.txt");
    expect(git(w.path, "status", "--porcelain")).toContain("?? b.txt");
    expect(git(ws.repoDir(ids.project), "for-each-ref", "--format=%(refname)", `refs/bossman/checkpoints/${ids.a}/`).split("\n")).toHaveLength(2);


    // A change made between runs is caught by the next run's "before" checkpoint, not shown as a turn.
    writeFileSync(path.join(w.path, "c.txt"), "by hand\n");
    expect(await ws.checkpoint(spec, "before the run")).toMatchObject({ turn: 3 });
    expect((await ws.lastTurnDiff(spec)).files.map((f) => f.path)).toEqual(["b.txt"]);
    writeFileSync(path.join(w.path, "b.txt"), "b2\n");
    expect(await ws.checkpoint(spec, "after a turn")).toMatchObject({ turn: 4, files: 1 });
    expect((await ws.lastTurnDiff(spec)).files).toEqual([{ path: "b.txt", added: 1, removed: 1 }]);

    // Released: the checkpoints go with the worktree.
    await ws.release(spec);
    expect(git(ws.repoDir(ids.project), "for-each-ref", `refs/bossman/checkpoints/${ids.a}/`)).toBe("");
  });
});

// BOS-832: the review-time clash check (BOS-426) must read the same current branch and main the merge gate will.
describe("the clash check reads a current branch and a current main (BOS-832)", () => {
  it("reports no clash when the branch already contains origin's main tip", async () => {
    const r = remote();
    const ws = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-ws-root-")));
    const spec = { projectId: ids.project, ticketId: ids.a, repoUrl: r.dir, baseRef: "main" };
    const w = await ws.ensure(spec);
    // The branch and main both touch the same line. The branch commit reaches the shared repo (a turn
    // checkpoint), then main moves and the agent merges main in on the branch (the HOL-585 shape): the
    // branch head holds main's tip and merges clean, but the shared ref is still the pre-merge commit.
    writeFileSync(path.join(w.path, "README.md"), "ticket side\n");
    git(w.path, "commit", "-qam", "ticket side");
    await ws.checkpoint(spec, "after a turn");
    r.commit("main side");
    git(w.path, "fetch", "-q", "origin");
    git(w.path, "-c", "user.name=t", "-c", "user.email=t@t", "merge", "-q", "--no-edit", "-X", "ours", "origin/main");
    // HOL-585's shape: the branch head already holds main's tip, so no clash is possible.
    expect(git(w.path, "merge-base", "--is-ancestor", git(r.dir, "rev-parse", "main"), "HEAD")).toBe("");
    expect(await ws.clash(spec, "main")).toEqual({ clashes: false, files: [] });
  });

  it("still reports a real clash", async () => {
    const r = remote();
    const ws = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-ws-root-")));
    const spec = { projectId: ids.project, ticketId: ids.a, repoUrl: r.dir, baseRef: "main" };
    const w = await ws.ensure(spec);
    writeFileSync(path.join(w.path, "README.md"), "ticket side\n");
    git(w.path, "commit", "-qam", "ticket side");
    r.commit("main side");
    const res = await ws.clash(spec, "main");
    expect(res.clashes).toBe(true);
    expect(res.files).toEqual(["README.md"]);
  });
});

describe("images for a ticket", () => {
  it("reads a screenshot from the ticket's worktree or plain working folder, never outside them, and caps the size", () => {
    const root = mkdtempSync(path.join(tmpdir(), "bm-ws-img-"));
    const ws = new Workspaces(root);
    const withRepo = "11111111-1111-4111-8111-111111111111";
    const plain = "22222222-2222-4222-8222-222222222222";
    mkdirSync(path.join(ws.ticketDir(withRepo), "shots"), { recursive: true });
    writeFileSync(path.join(ws.ticketDir(withRepo), "shots", "a.png"), "png bytes");
    mkdirSync(path.join(root, plain), { recursive: true });
    writeFileSync(path.join(root, plain, "b.png"), "more bytes");
    writeFileSync(path.join(root, "secret.txt"), "not yours");
    symlinkSync(path.join(root, "secret.txt"), path.join(root, plain, "link.png"));

    expect(ws.readImage(withRepo, "shots/a.png")).toEqual({ base64: Buffer.from("png bytes").toString("base64"), size: 9 });
    expect(ws.readImage(plain, path.join(root, plain, "b.png")).size).toBe(10);
    expect(() => ws.readImage(plain, "link.png")).toThrow("There's no link.png");
    expect(() => ws.readImage(plain, "../secret.txt")).toThrow("There's no ../secret.txt");
    expect(() => ws.readImage(plain, path.join(root, "secret.txt"))).toThrow("There's no");
    expect(() => ws.readImage(plain, "b.png", 4)).toThrow("images are limited to");
  });
});
