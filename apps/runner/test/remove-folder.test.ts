// BOS-4641: every removal of a checkout runs in BOS-3475's fence, held to the folder it means to remove. All folders here
// are made up. The fenced removal is wrapped so a test can see each call and ask it for more than its own folder.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { levelFor, probeLandlock } from "../src/fence.js";
import { retryRemoveFolder } from "../src/retry-remove-folder.js";

/** What each fenced removal was held to, and what the tests make it do besides. */
const seen = vi.hoisted(() => ({ calls: [] as { home: string; targets: string[] }[], alsoTry: [] as string[], fail: (_home: string) => false as boolean }));
vi.mock("../src/agent-history.js", async (original) => {
  const real = await original<typeof import("../src/agent-history.js")>();
  return {
    ...real,
    fencedRemover: (bin?: string) => async (home: string, targets: string[]) => {
      seen.calls.push({ home, targets });
      if (seen.fail(home)) return "fence: made to fail by the test";
      return real.fencedRemover(bin)(home, [...targets, ...seen.alsoTry]);
    },
  };
});
const { cleanUpFenceLine, removeFolder } = await import("../src/remove-folder.js");
const { inProcessRemover } = await import("../src/agent-history.js");
const { Workspaces } = await import("../src/workspace.js");

const fenceLive = levelFor(probeLandlock().abi).level !== "unavailable";
const HOUR = 3_600_000;

const dirs: string[] = [];
const temp = (prefix: string) => {
  const d = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};
beforeEach(() => {
  seen.calls.length = 0;
  seen.alsoTry = [];
  seen.fail = () => false;
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) await retryRemoveFolder(d);
});

/** A made-up checkout: nested folders, a read-only file and a link to a folder outside it. */
function checkout(dir: string, outside: string) {
  mkdirSync(path.join(dir, "src", "deep"), { recursive: true });
  writeFileSync(path.join(dir, "src", "deep", "a.txt"), "a");
  writeFileSync(path.join(dir, "locked.txt"), "x", { mode: 0o400 });
  symlinkSync(outside, path.join(dir, "link"));
  return dir;
}
function setup() {
  const root = temp("bm-remove-root-");
  const outside = temp("bm-remove-outside-");
  writeFileSync(path.join(outside, "keep.txt"), "keep");
  return { root, outside, keep: path.join(outside, "keep.txt"), aside: path.join(root, "tmp"), dir: checkout(path.join(root, "tickets", "one"), outside) };
}

describe("removing one folder", () => {
  it.skipIf(!fenceLive)("is refused a delete outside its folder, and still removes the checkout it was given", async () => {
    const { dir, aside, outside, keep } = setup();
    seen.alsoTry = [outside]; // the removal is told to delete the other folder as well
    expect(await removeFolder(dir, { fenced: true, asideRoot: aside })).toBe(null);
    expect(seen.calls).toHaveLength(1);
    expect(existsSync(dir)).toBe(false);
    expect(readdirSync(aside)).toEqual([]);
    expect(readFileSync(keep, "utf8")).toBe("keep");
  });

  it("the same request without the fence does delete the other folder: it is the fence that refuses", async () => {
    const { dir, outside } = setup();
    await inProcessRemover(dir, [dir, outside]);
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(outside)).toBe(false);
  });

  it.each([true, false])("removes links as links, never what they point at (fenced: %s)", async (fenced) => {
    if (fenced && !fenceLive) return;
    const { root, dir, aside, outside, keep } = setup();
    expect(await removeFolder(dir, { fenced, asideRoot: aside })).toBe(null);
    const link = path.join(root, "tickets", "two");
    symlinkSync(outside, link);
    expect(await removeFolder(link, { fenced, asideRoot: aside })).toBe(null);
    expect(readdirSync(path.join(root, "tickets"))).toEqual([]);
    expect(readFileSync(keep, "utf8")).toBe("keep");
    expect(await removeFolder(path.join(root, "tickets", "never-there"), { fenced, asideRoot: aside })).toBe(null);
  });

  it("frees the folder's place at once, so a new copy made there meanwhile stays", async () => {
    const { dir, aside } = setup();
    const remove = async (_home: string, targets: string[]) => {
      mkdirSync(dir);
      writeFileSync(path.join(dir, "new.txt"), "new");
      return inProcessRemover("", targets);
    };
    expect(await removeFolder(dir, { fenced: true, asideRoot: aside, remove })).toBe(null);
    expect(readdirSync(dir)).toEqual(["new.txt"]);
  });

  it.each([true, false])("has taken the folder from its place before it first waits, so a check made just before still holds (BOS-4051; fenced: %s)", async (fenced) => {
    const { dir, aside } = setup();
    const removal = removeFolder(dir, { fenced, asideRoot: aside, remove: inProcessRemover });
    expect(existsSync(dir)).toBe(false); // read with no await since the call
    expect(await removal).toBe(null);
  });

  it.skipIf(!fenceLive)("removes it where it stands when it can't be moved", async () => {
    const { root, dir, keep } = setup();
    writeFileSync(path.join(root, "a-file"), "");
    expect(await removeFolder(dir, { fenced: true, asideRoot: path.join(root, "a-file", "tmp") })).toBe(null);
    expect(seen.calls.map((c) => c.home)).toEqual([dir]);
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(keep)).toBe(true);
  });

  it("says so when the fenced removal fails, and never removes unfenced instead", async () => {
    const { dir, aside } = setup();
    seen.fail = () => true;
    expect(await removeFolder(dir, { fenced: true, asideRoot: aside })).toBe("fence: made to fail by the test");
    const [left] = readdirSync(aside);
    expect(existsSync(path.join(aside, left!, "src", "deep", "a.txt"))).toBe(true);
  });

  it("on a host that can't fence it removes the folder itself, as before, and the start-up line says so", async () => {
    const { dir, aside } = setup();
    expect(await removeFolder(dir, { fenced: false, asideRoot: aside })).toBe(null);
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(aside)).toBe(false);
    expect(seen.calls).toEqual([]);
    expect(cleanUpFenceLine(false)).toMatch(/^workspace clean-up: on, but not fenced/);
    expect(cleanUpFenceLine(true)).toMatch(/fenced to the folder/);
  });
});

const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: ENV }).trim();
const ids = { project: "11111111-1111-4111-8111-111111111111", ticket: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", job: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" };

/** Every kind of leftover the hourly clean-up takes, by the folder it stands in. */
const LEFTOVERS = ["tickets/dddddddd-dddd-4ddd-8ddd-dddddddddddd", "reviews/dddddddd-dddd-4ddd-8ddd-dddddddddddd", "scratch/eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", `check-jobs/${ids.job}`, `check-jobs/.${ids.job}.new`, `check-jobs-home/${ids.job}`, "jt/0123456789ab", "tmp/old-git-1"];
function leftovers(outside: string) {
  const root = temp("bm-remove-ws-");
  for (const l of LEFTOVERS) checkout(path.join(root, l), outside);
  const ws = new Workspaces(root);
  ws.fenceCloneGit = true;
  return { root, ws };
}

describe.skipIf(!fenceLive)("the workspace clean-up on a host that can fence", () => {
  it("holds each hourly removal to its own folder", async () => {
    const { outside, keep } = setup();
    const { root, ws } = leftovers(outside);
    seen.alsoTry = [outside];
    const { removed } = await ws.housekeeping(Date.now() + 8 * 24 * HOUR);
    expect(LEFTOVERS.filter((l) => existsSync(path.join(root, l)))).toEqual([]);
    expect(readdirSync(path.join(root, "tmp"))).toEqual([]);
    expect(removed).toHaveLength(LEFTOVERS.length - 1); // tmp entries go without being listed, as before
    // One fenced removal per leftover, each held to that one folder in the runner's own tmp/ and nothing wider.
    expect(seen.calls).toHaveLength(LEFTOVERS.length);
    for (const c of seen.calls) {
      expect(c.targets).toEqual([c.home]);
      expect(path.dirname(c.home)).toBe(path.join(root, "tmp"));
    }
    expect(new Set(seen.calls.map((c) => c.home)).size).toBe(LEFTOVERS.length);
    expect(existsSync(keep)).toBe(true);
  });

  it("logs a removal that fails, goes on with the others, and takes the leftover on a later pass", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { root, ws } = leftovers(setup().outside);
    seen.fail = (home) => home === seen.calls[0]!.home; // the first folder of the pass can't be removed, however often it is tried
    const at = Date.now() + 8 * 24 * HOUR;
    const { removed } = await ws.housekeeping(at);
    expect(removed).toHaveLength(LEFTOVERS.length - 2); // the others went; the failed one isn't counted as removed
    expect(warn.mock.calls.flat().join("\n")).toMatch(/couldn't remove everything in .*tickets\/dddddddd.*hourly clean-up will try again: fence: made to fail/);
    expect(readdirSync(path.join(root, "tmp"))).toEqual([path.basename(seen.calls[0]!.home)]);
    seen.fail = () => false;
    await ws.housekeeping(at);
    expect(readdirSync(path.join(root, "tmp"))).toEqual([]);
  });

  it("reports a kept scratch as removed only when its fenced removal worked", async () => {
    const root = temp("bm-remove-ws-");
    const ws = new Workspaces(root);
    ws.fenceCloneGit = true;
    checkout(ws.scratchDir(ids.ticket), setup().outside);
    const lines: string[] = [];
    vi.spyOn(console, "warn").mockImplementation((line: unknown) => void lines.push(String(line)));
    vi.spyOn(console, "log").mockImplementation((line: unknown) => void lines.push(String(line)));
    seen.fail = () => true;
    const at = Date.now() + 8 * 24 * HOUR;
    expect((await ws.housekeeping(at)).removed).toEqual([]);
    expect(lines.filter((l) => l.includes("removed kept scratch"))).toEqual([]);
    expect(lines.join("\n")).toMatch(/couldn't remove everything in .*scratch/);

    seen.fail = () => false;
    checkout(ws.scratchDir(ids.ticket), setup().outside);
    expect((await ws.housekeeping(at)).removed).toEqual([ids.ticket]);
    expect(lines.filter((l) => l.includes(`removed kept scratch of ticket ${ids.ticket}`))).toHaveLength(1);
  });

  it("holds the removals of a released ticket and of an ended check job to their folders too", async () => {
    const { outside, keep } = setup();
    const url = temp("bm-remove-remote-");
    git(url, "init", "-q", "-b", "main");
    writeFileSync(path.join(url, "README.md"), "v1\n");
    git(url, "add", ".");
    git(url, "commit", "-q", "-m", "v1");
    const root = temp("bm-remove-ws-");
    const ws = new Workspaces(root);
    ws.fenceCloneGit = true;
    const spec = { projectId: ids.project, ticketId: ids.ticket, repoUrl: url, baseRef: "main" };
    const copy = await ws.ensure(spec);
    const review = await ws.ensureReview(spec);
    const scratch = ws.scratchDir(ids.ticket);
    mkdirSync(scratch, { recursive: true });
    const old = new Date(Date.now() - 48 * HOUR);
    utimesSync(scratch, old, old);
    expect(seen.calls).toEqual([]); // nothing was in the way while they were made

    seen.alsoTry = [outside];
    await ws.release(spec);
    expect([copy.path, review.path, scratch].filter((p) => existsSync(p))).toEqual([]);
    expect(seen.calls).toHaveLength(3);

    seen.calls.length = 0;
    const r = await ws.runCommitCheck({ projectId: ids.project, jobId: ids.job, commit: git(url, "rev-parse", "HEAD") }, "echo ok", 60_000);
    expect(r.ok).toBe(true);
    expect(seen.calls.length).toBeGreaterThanOrEqual(1);
    expect(existsSync(path.join(root, "check-jobs", ids.job))).toBe(false);
    expect(seen.calls.every((c) => path.dirname(c.home) === path.join(root, "tmp"))).toBe(true);
    expect(readdirSync(path.join(root, "tmp"))).toEqual([]);
    expect(existsSync(keep)).toBe(true);
  });
});
