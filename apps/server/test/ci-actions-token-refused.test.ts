// BOS-4238: when GitHub refuses the second account's token (GIT_CI_TOKEN) as suspended, blocked or revoked, the owner's own
// GIT_TOKEN is never used in its place for an Actions write (a re-run or a cancel). A refusal about permission (BOS-2345) still
// falls back. GitHub's real wording for a suspended account is not yet confirmed from a real refusal: every message below is
// MADE UP for the test, and a 401 is the one status that always counts.
import { describe, expect, it } from "vitest";
import { cancelRefusalOf, publishAndWait, pushRefusalOf, rerunRunWith, withActionsToken, type ActionsRefusal, type CiPauseGate, type CiPauseState, type CiTarget, type PublishDeps } from "../src/services/ci-publish.js";
import { actionsRefusalKind, gitHostService, type CancelAnswer, type CiRun, type CiStatus, type GitHostConfig, type RerunAnswer } from "../src/services/git-hosts.js";

const cfg: GitHostConfig = { kind: "github", apiBase: "https://api.example.com", owner: "acme", repo: "app" };
const timing = { pollMs: 1, graceMs: 1_000, ceilingMs: 60_000, retryMs: 1 };
const run = (over: Partial<CiRun> = {}): CiRun => ({ id: 1, name: "test", url: "https://example.com/run/7", runId: 7, ...over });
const failed: CiStatus = { state: "failed", failed: [run()], waiting: [], billing: false };
const cancelled: CiStatus = { state: "cancelled", failed: [], waiting: [], billing: false, cancelled: [run({ name: "check" })] };
const timedOut: CiStatus = { state: "timed_out", failed: [], waiting: [], billing: false, timedOut: [run({ limitMinutes: 50 })] };
const passed: CiStatus = { state: "passed", failed: [], waiting: [], billing: false };

// Made-up refusals (labelled: not GitHub's recorded wording).
const SUSPENDED = { status: 403, said: "Sorry. Your account was suspended." };
const NO_PERMISSION = { status: 403, said: "Resource not accessible by personal access token" };

type Refusal = { status: number; said: string } | null;

/** A fake GitHub: the second account's token ("ci-token") is refused with `ciRefusal`; GIT_TOKEN ("main-token") is accepted. */
function fakeGitHub(ciRefusal: Refusal, state: CiStatus) {
  const calls: Array<{ what: string; token: string }> = [];
  let accepted = false;
  const answer = (what: string, token: string): RerunAnswer => {
    calls.push({ what, token });
    if (token === "ci-token" && ciRefusal) return { ok: false, status: ciRefusal.status, said: ciRefusal.said, why: `the git token can't re-run GitHub jobs; GitHub answered ${ciRefusal.status}: ${ciRefusal.said}` };
    accepted = true;
    return { ok: true };
  };
  const hosts = {
    ciStatus: async (_c: GitHostConfig, _token: string, sha: string) => (sha === "target" || accepted ? passed : state),
    workflowRuns: async () => [],
    rerunRun: async (_c: GitHostConfig, token: string) => answer("rerun", token).ok,
    rerunRunAnswer: async (_c: GitHostConfig, token: string) => answer("rerun", token),
    rerunFailedJobs: async (_c: GitHostConfig, token: string) => answer("rerun-failed-jobs", token),
  };
  return { hosts, calls, tokensUsed: () => calls.map((c) => c.token) };
}

function fakeGate(initial: CiPauseState | null = null, opts: { markThrows?: boolean; fellBackThrows?: boolean } = {}) {
  let state = initial;
  const marks: ActionsRefusal[] = [];
  const events: string[] = [];
  const fallbacks: Array<{ refusal: ActionsRefusal | null; what: string }> = [];
  const gate: CiPauseGate = {
    fellBack: async (refusal, what) => {
      fallbacks.push({ refusal, what });
      if (opts.fellBackThrows) throw new Error("activity log is down");
    },
    active: async () => state,
    mark: async (r) => {
      marks.push(r);
      if (opts.markThrows) throw new Error("database is down");
      state = { said: r.said, until: new Date(Date.now() + 60_000), ...(r.status !== undefined ? { status: r.status } : {}) };
    },
    recovered: async () => void events.push("recovered"),
  };
  return { gate, marks, events, fallbacks };
}

async function wait(target: CiTarget, hosts: PublishDeps["hosts"], extra: Partial<PublishDeps> = {}) {
  const pushed: string[] = [];
  const flake: Array<{ accepted: boolean; refused?: string }> = [];
  const deps: PublishDeps = {
    hosts,
    target,
    timing,
    publish: async (commit) => (pushed.push(commit), ({ status: "published", branch: "bossman-ci/x", hasWorkflows: true, commit }) as never),
    announce: async () => {},
    flakeRetry: async () => ({ retry: true, files: ["test/a.test.ts"] }),
    announceFlakeRetry: async (_a, accepted, refused) => void flake.push({ accepted, ...(refused ? { refused } : {}) }),
    ...extra,
  };
  const outcome = await publishAndWait(deps, { commit: "merge", tree: "tree", targetSha: "target" }, { stopped: false });
  return { outcome, pushed, flake };
}

describe("BOS-4238: what counts as GitHub refusing the account, not its permission", () => {
  it.each<[number, string, "stopped" | "other", string]>([
    // [status, message, kind, why]
    [401, "Bad credentials", "stopped", "a 401 is always the account or its token"],
    [401, "", "stopped", "a 401 with no words"],
    [403, "Sorry. Your account was suspended.", "stopped", "made-up suspended wording"],
    [403, "This token has been revoked.", "stopped", "made-up revoked wording"],
    [403, "Your account has been blocked from using the API.", "stopped", "made-up blocked wording"],
    [403, "Bad credentials", "stopped", "bad credentials on a 403"],
    [403, "The user account is disabled.", "stopped", "a disabled account"],
    [403, "Resource not accessible by personal access token", "other", "the Actions-write permission the fall back was written for"],
    [403, "Must have admin rights to Repository.", "other", "a missing collaborator right"],
    [403, "Actions has been disabled for this repository.", "other", "the repository's setting, not the account"],
    [403, "Repository access blocked", "other", "no account or token named"],
    [403, "", "other", "a 403 with no words keeps the old fall back"],
    [404, "Not Found", "other", "a second account not yet a collaborator"],
    [500, "Your account was suspended", "other", "only 401 and 403 count"],
    [422, "token revoked", "other", "only 401 and 403 count"],
  ])("%i %j is %s (%s)", (status, message, kind) => {
    expect(actionsRefusalKind(status, message)).toBe(kind);
  });

  it("no status at all is 'other' (an error that never reached GitHub's answer)", () => {
    expect(actionsRefusalKind(undefined, "Your account was suspended")).toBe("other");
  });
});

// BOS-4254: the runner's push of the merge copy is refused. The first line is the live wording recorded on 12 Dec from the 15
// refused pushes of 11 Dec (our records cut the text before git's status line, so it has none); the rest are MADE UP for the test.
const PUSH = "Couldn't push the merge commit to bossman-ci/6d1f for the git host's CI: ";
const RECORDED = `${PUSH}remote: Your account is suspended. Please visit https://support.github`;
describe("BOS-4254: reading a refused push from the runner's error text", () => {
  it.each<[string, string, { status: number } | null, "stopped" | "other" | "rate_limited" | null]>([
    // [name, text, expected refusal status, kind]
    ["the recorded wording, no status line", RECORDED, { status: 403 }, "stopped"],
    ["the recorded wording plus git's 403 line", `${RECORDED}\nfatal: unable to access 'https://example.com/acme/app.git/': The requested URL returned error: 403`, { status: 403 }, "stopped"],
    ["authentication failed", `${PUSH}fatal: Authentication failed for 'https://example.com/acme/app.git/'`, { status: 401 }, "stopped"],
    ["invalid username or password", `${PUSH}remote: Invalid username or password.\nfatal: Authentication failed`, { status: 401 }, "stopped"],
    ["a 401 line", `${PUSH}fatal: unable to access 'https://example.com/acme/app.git/': The requested URL returned error: 401`, { status: 401 }, "stopped"],
    ["a 401 line with no 'fatal:' before it", `${PUSH}The requested URL returned error: 401`, { status: 401 }, "stopped"],
    ["git's RPC failed line with a 401", `${PUSH}error: RPC failed; HTTP 401 curl 22 The requested URL returned error: 401\nfatal: the remote end hung up unexpectedly`, { status: 401 }, "stopped"],
    // BOS-4688: GitHub's warnings quote the branch's file names, which can hold the words of git's status line.
    ["a large-file warning naming a file 'returned error: 401.txt'", `${PUSH}remote: warning: File returned error: 401.txt is 60.00 MB\nfatal: the remote end hung up unexpectedly`, null, null],
    ["a large-file warning naming a file with git's whole status words", `${PUSH}remote: warning: File The requested URL returned error: 401.txt is 60.00 MB\nfatal: the remote end hung up unexpectedly`, null, null],
    ["an account line beside a file named for another status", `${PUSH}remote: warning: File returned error: 500.txt is 60.00 MB\nremote: Your account is suspended.`, { status: 403 }, "stopped"],
    ["a revoked token with no status line", `${PUSH}remote: This token has been revoked.`, { status: 403 }, "stopped"],
    ["a blocked account with no status line", `${PUSH}remote: The user account is blocked.`, { status: 403 }, "stopped"],
    ["a leading space or newline does not hide it", `\n  ${RECORDED}`, { status: 403 }, "stopped"],
    ["GitHub's longer wording after 'Sorry.'", `${PUSH}remote: Sorry. Your account was suspended.`, { status: 403 }, "stopped"],
    ["the account line after 300 characters of other remote output", `${PUSH}remote: ${"x".repeat(300)}\nremote: Your account is suspended.`, { status: 403 }, "stopped"],
    ["a suspended-looking word but a 502 line", `${PUSH}remote: Your account is suspended.\nThe requested URL returned error: 502`, { status: 502 }, "other"],
    ["a plain 'Permission to ... denied' 403", `${PUSH}remote: Permission to acme/app.git denied to ci-user.\nfatal: unable to access 'https://example.com/acme/app.git/': The requested URL returned error: 403`, null, null],
    ["a permission denied on a repo and user named for suspension", `${PUSH}remote: Permission to suspend-co/revoked-app.git denied to account-suspended.\nfatal: unable to access 'https://example.com/suspend-co/revoked-app.git/': The requested URL returned error: 403`, null, null],
    ["a workflow-scope refusal", `${PUSH}remote: error: refusing to allow a Personal Access Token to create or update workflow \`.github/workflows/ci.yml\` without \`workflow\` scope\nThe requested URL returned error: 403`, null, null],
    ["a workflow-scope refusal naming suspend-idle.yml", `${PUSH}To https://example.com/acme/app.git\n ! [remote rejected] abc -> bossman-ci/6d1f (refusing to allow a Personal Access Token to create or update workflow \`.github/workflows/suspend-idle.yml\` without \`workflow\` scope)`, null, null],
    ["a workflow-scope refusal naming revoked-keys.yml, cut before git's ref line", `${PUSH}remote: error: refusing to allow a Personal Access Token to create or update workflow \`.github/workflows/revoked-keys.yml\` without \`workflow\` scope`, null, null],
    ["a file over 100 MB named suspend-demo.mp4", `${PUSH}remote: error: File assets/suspend-demo.mp4 is 150.00 MB; this exceeds GitHub's file size limit of 100.00 MB\nremote: error: GH001: Large files detected.`, null, null],
    ["a large-file line naming revoked-list.bin", `${PUSH}remote: error: GH001: Large files detected.\nremote: error: File docs/revoked-list.bin is 150.00 MB`, null, null],
    ["push protection naming revoked-keys.ts", `${PUSH}remote: error: GH013: Repository rule violations found for refs/heads/bossman-ci/6d1f.\nremote: - Push cannot contain secrets\nremote:   path: test/revoked-keys.ts:1\n ! [remote rejected] abc -> x (push declined due to repository rule violations)`, null, null],
    ["a warning about a file named like an account line", `${PUSH}remote: warning: File account is suspended.txt is 60.00 MB`, null, null],
    ["a content answer that also carries an account line", `${PUSH}remote: Your account is suspended.\n ! [remote rejected] abc -> x (made up)`, null, null],
    ["an unreachable repo named suspend-app", `${PUSH}fatal: unable to access 'https://example.com/acme/suspend-app.git/': Could not resolve host: example.com`, null, null],
    ["a scanner that blocked something else", `${PUSH}remote: Token scanning blocked the push.`, null, null],
    ["a 429", `${PUSH}fatal: unable to access 'https://example.com/acme/app.git/': The requested URL returned error: 429`, null, null],
    ["a 502", `${PUSH}The requested URL returned error: 502`, null, null],
    ["a non-fast-forward", `${PUSH}! [rejected] abc -> bossman-ci/6d1f (non-fast-forward)`, null, null],
    ["a network fault", `${PUSH}fatal: Could not resolve host: example.com`, null, null],
    ["a bare internal server error", `${PUSH}remote: Internal Server Error`, null, null],
    ["Boss Man's own secrets scan quoting the words", "Not pushed to GitHub: the secrets scan found something in the branch.\nYour account is suspended", null, null],
    ["the words with no push prefix", "remote: Your account is suspended.", null, null],
    ["the prefix only in the middle", `Error: wrapped. ${RECORDED}`, null, null],
    ["an empty text", "", null, null],
  ])("%s", (_name, text, want, kind) => {
    const got = pushRefusalOf(text);
    if (!want) return expect(got).toBeNull();
    expect(got).toMatchObject(want);
    expect(actionsRefusalKind(got!.status, got!.said)).toBe(kind);
  });

  it("keeps git's words after the prefix, redacted and cut to 200 characters", () => {
    const token = `ghp_${"D".repeat(36)}`;
    const got = pushRefusalOf(`${PUSH}remote: Your account is suspended ${token} ${"y".repeat(400)}`)!;
    expect(got.said.startsWith("remote: Your account is suspended")).toBe(true);
    expect(got.said).not.toContain(token);
    expect(got.said.length).toBeLessThanOrEqual(200);
  });
});

describe("BOS-4254: a refused push through publishAndWait", () => {
  const refusing = (text: string) => ({ publish: async () => Promise.reject(new Error(text)) as never });
  const pushTargets: Array<[string, () => CiTarget & { _g: ReturnType<typeof fakeGate> }]> = [
    ["the merge gate's target (actionsToken set)", () => { const _g = fakeGate(); return { cfg, token: "main-token", actionsToken: "ci-token", pause: _g.gate, _g }; }],
    ["the pre-review target (never writes with the owner's token)", () => { const _g = fakeGate(); return { cfg, token: "main-token", actionsToken: "ci-token", ownerTokenNeverWrites: true, pause: _g.gate, _g }; }],
  ];

  it.each(pushTargets)("%s: the recorded wording marks the pause once and answers paused; nothing is read or pushed after", async (_n, make) => {
    const { _g, ...target } = make();
    const gh = fakeGitHub(null, passed);
    const r = await wait(target, gh.hosts as never, refusing(RECORDED));
    expect(r.outcome).toMatchObject({ kind: "paused", said: expect.stringContaining("Your account is suspended") });
    expect(_g.marks).toHaveLength(1);
    expect(_g.marks[0]).toMatchObject({ status: 403 });
    expect(gh.calls).toEqual([]);
    expect(_g.events).toEqual([]);
  });

  it("a pause that can't be stored (the database is down) still answers paused", async () => {
    const g = fakeGate(null, { markThrows: true });
    const r = await wait({ cfg, token: "main-token", actionsToken: "ci-token", pause: g.gate }, fakeGitHub(null, passed).hosts as never, refusing(RECORDED));
    expect(r.outcome.kind).toBe("paused");
    expect(g.marks).toHaveLength(1);
  });

  it("without a second account the owner's own token pushed: the error is thrown as before and no pause is marked", async () => {
    const g = fakeGate();
    await expect(wait({ cfg, token: "main-token", pause: g.gate }, fakeGitHub(null, passed).hosts as never, refusing(RECORDED))).rejects.toThrow("Your account is suspended");
    expect(g.marks).toEqual([]);
  });

  it.each([
    ["a plain permission denied", `${PUSH}remote: Permission to acme/app.git denied to ci-user.\nThe requested URL returned error: 403`],
    ["a workflow-scope refusal", `${PUSH}remote: refusing to allow a Personal Access Token to create or update workflow without \`workflow\` scope`],
    ["a non-fast-forward", `${PUSH}! [rejected] abc -> x (non-fast-forward)`],
    ["a 502", `${PUSH}The requested URL returned error: 502`],
    ["a network fault", `${PUSH}fatal: Could not resolve host: example.com`],
    ["a large-file warning naming a file 'returned error: 401.txt'", `${PUSH}remote: warning: File returned error: 401.txt is 60.00 MB\nfatal: the remote end hung up unexpectedly`],
    ["Boss Man's own secrets scan that quotes the words","Not pushed to GitHub: the secrets scan found something in the branch.\nYour account is suspended"],
  ])("%s is thrown unchanged, with no pause marked", async (_n, text) => {
    const g = fakeGate();
    await expect(wait({ cfg, token: "main-token", actionsToken: "ci-token", pause: g.gate }, fakeGitHub(null, passed).hosts as never, refusing(text))).rejects.toThrow(text.slice(0, 30));
    expect(g.marks).toEqual([]);
  });

  it("while a pause is on no push is made at all (BOS-4238), also for the pre-review target", async () => {
    let pushes = 0;
    const g = fakeGate({ said: "x", until: new Date(Date.now() + 60_000) });
    const r = await wait({ cfg, token: "main-token", actionsToken: "ci-token", ownerTokenNeverWrites: true, pause: g.gate }, fakeGitHub(null, passed).hosts as never, { publish: async () => (pushes++, Promise.reject(new Error(RECORDED))) as never });
    expect(r.outcome).toEqual({ kind: "paused", said: "x" });
    expect(pushes).toBe(0);
  });

  it("a push GitHub takes reports the second account as recovered, also for the pre-review target", async () => {
    const g = fakeGate();
    await wait({ cfg, token: "main-token", actionsToken: "ci-token", ownerTokenNeverWrites: true, pause: g.gate }, fakeGitHub(null, passed).hosts as never);
    expect(g.events).toEqual(["recovered"]);
  });
});

describe("BOS-4238: the flake retry (rerun-failed-jobs)", () => {
  it.each([
    ["a 401", { status: 401, said: "Bad credentials" }],
    ["a 403 saying the account is suspended", SUSPENDED],
  ])("%s is never answered with GIT_TOKEN: the merge is held as paused and the refusal is marked once", async (_n, refusal) => {
    const gh = fakeGitHub(refusal, failed);
    const g = fakeGate();
    const r = await wait({ cfg, token: "main-token", actionsToken: "ci-token", pause: g.gate }, gh.hosts as never);
    expect(gh.tokensUsed()).toEqual(["ci-token"]);
    expect(r.outcome).toEqual({ kind: "paused", said: refusal.said });
    expect(g.marks).toEqual([refusal]);
    // The retry was not announced as refused ("goes back as before"): nothing is sent back, the merge is held.
    expect(r.flake).toEqual([]);
  });

  it("a plain permission refusal still falls back to GIT_TOKEN (BOS-2345) and the retry goes ahead", async () => {
    const gh = fakeGitHub(NO_PERMISSION, failed);
    const g = fakeGate();
    const r = await wait({ cfg, token: "main-token", actionsToken: "ci-token", pause: g.gate }, gh.hosts as never);
    expect(gh.tokensUsed()).toEqual(["ci-token", "main-token"]);
    expect(r.outcome.kind).toBe("passed");
    expect(g.marks).toEqual([]);
  });

  it("a 404 (the second account is not a collaborator yet) still falls back", async () => {
    const gh = fakeGitHub({ status: 404, said: "Not Found" }, failed);
    const r = await wait({ cfg, token: "main-token", actionsToken: "ci-token", pause: fakeGate().gate }, gh.hosts as never);
    expect(gh.tokensUsed()).toEqual(["ci-token", "main-token"]);
    expect(r.outcome.kind).toBe("passed");
  });

  it("without a place to store the pause, a suspended account still never reaches GIT_TOKEN", async () => {
    const gh = fakeGitHub(SUSPENDED, failed);
    const r = await wait({ cfg, token: "main-token", actionsToken: "ci-token" }, gh.hosts as never);
    expect(gh.tokensUsed()).toEqual(["ci-token"]);
    expect(r.outcome.kind).toBe("paused");
  });

  it("a pause that can't be stored (the database is down) still never reaches GIT_TOKEN", async () => {
    const gh = fakeGitHub(SUSPENDED, failed);
    const g = fakeGate(null, { markThrows: true });
    const r = await wait({ cfg, token: "main-token", actionsToken: "ci-token", pause: g.gate }, gh.hosts as never);
    expect(gh.tokensUsed()).toEqual(["ci-token"]);
    expect(r.outcome.kind).toBe("paused");
    expect(g.marks).toHaveLength(1);
  });

  it("with no second account's token, GIT_TOKEN is the one token, as before, and no pause applies", async () => {
    const gh = fakeGitHub(SUSPENDED, failed);
    const r = await wait({ cfg, token: "main-token", pause: fakeGate({ said: "x", until: new Date(Date.now() + 60_000) }).gate }, gh.hosts as never);
    expect(gh.tokensUsed()).toEqual(["main-token"]);
    expect(r.outcome.kind).toBe("passed");
  });
});

describe("BOS-4238: a cancelled run's re-run and a timed-out job's re-run", () => {
  it("a cancelled run's re-run with a suspended second account: no call with GIT_TOKEN, outcome paused", async () => {
    const gh = fakeGitHub(SUSPENDED, cancelled);
    const g = fakeGate();
    const r = await wait({ cfg, token: "main-token", actionsToken: "ci-token", pause: g.gate }, gh.hosts as never);
    expect(gh.calls).toEqual([{ what: "rerun", token: "ci-token" }]);
    expect(r.outcome).toEqual({ kind: "paused", said: SUSPENDED.said });
  });

  it("a cancelled run's re-run with a permission refusal still falls back", async () => {
    const gh = fakeGitHub(NO_PERMISSION, cancelled);
    const r = await wait({ cfg, token: "main-token", actionsToken: "ci-token", pause: fakeGate().gate }, gh.hosts as never);
    expect(gh.tokensUsed()).toEqual(["ci-token", "main-token"]);
    expect(r.outcome.kind).toBe("passed");
  });

  it("a timed-out job's re-run with a suspended second account: the whole-run re-run is not tried either, nothing reaches GIT_TOKEN", async () => {
    const gh = fakeGitHub(SUSPENDED, timedOut);
    const r = await wait({ cfg, token: "main-token", actionsToken: "ci-token", pause: fakeGate().gate }, gh.hosts as never);
    expect(gh.calls).toEqual([{ what: "rerun-failed-jobs", token: "ci-token" }]);
    expect(r.outcome).toEqual({ kind: "paused", said: SUSPENDED.said });
  });
});

describe("BOS-4238: while the pause is on, nothing is asked of GitHub with either token", () => {
  it("publishAndWait pushes nothing and reads nothing: the merge is paused at once", async () => {
    const gh = fakeGitHub(null, failed);
    let reads = 0;
    const hosts = { ...gh.hosts, ciStatus: async () => (reads++, passed) };
    const g = fakeGate({ said: SUSPENDED.said, until: new Date(Date.now() + 60_000) });
    const r = await wait({ cfg, token: "main-token", actionsToken: "ci-token", pause: g.gate }, hosts as never);
    expect(r.outcome).toEqual({ kind: "paused", said: SUSPENDED.said });
    expect(r.pushed).toEqual([]);
    expect(reads).toBe(0);
    expect(gh.calls).toEqual([]);
  });

  it("an Actions write makes no call at all: not with the second account's token, not with GIT_TOKEN", async () => {
    const used: string[] = [];
    const g = fakeGate({ said: SUSPENDED.said, until: new Date(Date.now() + 60_000) });
    const r = await withActionsToken({ cfg, token: "main-token", actionsToken: "ci-token", pause: g.gate }, async (t) => (used.push(t), true), Boolean, () => null);
    expect(used).toEqual([]);
    expect(r).toEqual({ paused: { said: SUSPENDED.said } });
  });

  it("a pause that has run out is not a pause: the second account is tried once more, and its success is reported as recovered", async () => {
    const gh = fakeGitHub(null, failed);
    const g = fakeGate(null);
    const r = await wait({ cfg, token: "main-token", actionsToken: "ci-token", pause: g.gate }, gh.hosts as never);
    expect(gh.tokensUsed()).toEqual(["ci-token"]);
    expect(r.outcome.kind).toBe("passed");
    // Once for the push GitHub took, once for the re-run it then took (each clears an earlier pause; the second finds none).
    expect(g.events).toEqual(["recovered", "recovered"]);
  });

  // Round 1 (infra review): an account reinstated after an appeal passes with no re-run or cancel, so only the push shows it works.
  it("a clean push and pass, with no re-run, reports the second account as recovered; with no second account's token it reports nothing", async () => {
    const gh = fakeGitHub(null, passed);
    const g = fakeGate(null);
    const r = await wait({ cfg, token: "main-token", actionsToken: "ci-token", pause: g.gate }, gh.hosts as never);
    expect(r.outcome.kind).toBe("passed");
    expect(gh.calls).toEqual([]);
    expect(g.events).toEqual(["recovered"]);
    const none = fakeGate(null);
    await wait({ cfg, token: "main-token", pause: none.gate }, fakeGitHub(null, passed).hosts as never);
    expect(none.events).toEqual([]);
  });
});

describe("BOS-4238: a host that keeps no status (the boolean rerunRun) keeps the old fall back", () => {
  it("rerunRunWith tries GIT_TOKEN after a refusal it can't read", async () => {
    const used: string[] = [];
    const hosts = { rerunRun: async (_c: GitHostConfig, token: string) => (used.push(token), token === "main-token") };
    const got = await rerunRunWith(hosts, { cfg, token: "main-token", actionsToken: "ci-token", pause: fakeGate().gate }, 7);
    expect(used).toEqual(["ci-token", "main-token"]);
    expect(got).toEqual({ ok: true });
  });
});

// BOS-4265: when the owner's token is used after a refusal that was not read as a suspension, GitHub's status and words are recorded.
describe("BOS-4265: the fall back puts GitHub's refusal on record", () => {
  it("a 404 from the second account, then GIT_TOKEN: one record with the status and words, and GIT_TOKEN is used as before", async () => {
    const gh = fakeGitHub({ status: 404, said: "Not Found" }, failed);
    const g = fakeGate();
    const r = await wait({ cfg, token: "main-token", actionsToken: "ci-token", pause: g.gate }, gh.hosts as never);
    expect(gh.tokensUsed()).toEqual(["ci-token", "main-token"]);
    expect(r.outcome.kind).toBe("passed");
    expect(g.fallbacks).toEqual([{ refusal: { status: 404, said: "Not Found" }, what: "re-run failed jobs" }]);
  });

  it("a 403 about the permission is recorded, and the whole-run re-run says it is a re-run", async () => {
    const gh = fakeGitHub(NO_PERMISSION, cancelled);
    const g = fakeGate();
    await wait({ cfg, token: "main-token", actionsToken: "ci-token", pause: g.gate }, gh.hosts as never);
    expect(g.fallbacks).toEqual([{ refusal: NO_PERMISSION, what: "re-run" }]);
  });

  it("a 403 that says suspended pauses and records no fall back: GIT_TOKEN is never used", async () => {
    const gh = fakeGitHub(SUSPENDED, failed);
    const g = fakeGate();
    await wait({ cfg, token: "main-token", actionsToken: "ci-token", pause: g.gate }, gh.hosts as never);
    expect(g.fallbacks).toEqual([]);
    expect(gh.tokensUsed()).toEqual(["ci-token"]);
  });

  it("nothing is recorded when the second account's token worked, or when there is no second account's token", async () => {
    const ok = fakeGate();
    await wait({ cfg, token: "main-token", actionsToken: "ci-token", pause: ok.gate }, fakeGitHub(null, failed).hosts as never);
    const none = fakeGate();
    await wait({ cfg, token: "main-token", pause: none.gate }, fakeGitHub(null, failed).hosts as never);
    expect(ok.fallbacks).toEqual([]);
    expect(none.fallbacks).toEqual([]);
  });

  it("a refusal with no status (a host that keeps none) is recorded with no words", async () => {
    const hosts = { rerunRun: async (_c: GitHostConfig, token: string) => token === "main-token" };
    const g = fakeGate();
    await rerunRunWith(hosts, { cfg, token: "main-token", actionsToken: "ci-token", pause: g.gate }, 7);
    expect(g.fallbacks).toEqual([{ refusal: null, what: "re-run" }]);
  });

  it("a record that fails (the activity log is down) does not stop the call: GIT_TOKEN's answer is returned", async () => {
    const gh = fakeGitHub({ status: 404, said: "Not Found" }, failed);
    const g = fakeGate(null, { fellBackThrows: true });
    const r = await wait({ cfg, token: "main-token", actionsToken: "ci-token", pause: g.gate }, gh.hosts as never);
    expect(g.fallbacks).toHaveLength(1);
    expect(gh.tokensUsed()).toEqual(["ci-token", "main-token"]);
    expect(r.outcome.kind).toBe("passed");
  });

  it("a record that throws before it returns a promise does not stop the call either", async () => {
    const gate: CiPauseGate = { active: async () => null, mark: async () => {}, fellBack: () => { throw new Error("sync failure"); } };
    const used: string[] = [];
    const r = await withActionsToken({ cfg, token: "main-token", actionsToken: "ci-token", pause: gate }, async (t) => (used.push(t), t === "main-token"), Boolean, () => ({ status: 404, said: "Not Found" }));
    expect(used).toEqual(["ci-token", "main-token"]);
    expect(r.got).toBe(true);
  });

  it("a target whose owner token never writes (pre-review) makes no fall back, so records none", async () => {
    const g = fakeGate();
    const used: string[] = [];
    const r = await withActionsToken({ cfg, token: "main-token", actionsToken: "ci-token", pause: g.gate, ownerTokenNeverWrites: true }, async (t) => (used.push(t), false), Boolean, () => ({ status: 404, said: "Not Found" }));
    expect(used).toEqual(["ci-token"]);
    expect(r.secondOnly).toBe(true);
    expect(g.fallbacks).toHaveLength(0);
  });
});

describe("BOS-4238: through the real GitHub client (a stubbed network)", () => {
  const mainToken = `ghp_${"A".repeat(36)}`;
  const ciToken = `ghp_${"B".repeat(36)}`;
  function client(reply: (who: "ci" | "main", url: string) => { status: number; message: string }) {
    const asked: string[] = [];
    const hosts = gitHostService({
      fetch: (async (url: string, init: RequestInit) => {
        const auth = String((init.headers as Record<string, string>).authorization ?? "");
        const who = auth === `Bearer ${ciToken}` ? "ci" : "main";
        asked.push(`${who} ${init.method} ${new URL(url).pathname}`);
        const { status, message } = reply(who, url);
        return new Response(JSON.stringify(status < 300 ? { workflow_runs: [{ id: 5, status: "in_progress", head_sha: "abc" }] } : { message }), { status, headers: { "content-type": "application/json" } });
      }) as typeof fetch,
    });
    return { hosts, asked };
  }

  it("a 401 on the re-run: only the second account's token is used, GitHub's words are kept, and no token value is in the answer", async () => {
    const { hosts, asked } = client((who) => (who === "ci" ? { status: 401, message: `Bad credentials ${ciToken}` } : { status: 201, message: "" }));
    const g = fakeGate();
    const got = await rerunRunWith(hosts, { cfg, token: mainToken, actionsToken: ciToken, pause: g.gate }, 7);
    expect(asked).toEqual(["ci POST /repos/acme/app/actions/runs/7/rerun"]);
    expect(got).toMatchObject({ ok: false, paused: true, status: 401 });
    expect(JSON.stringify(got)).not.toMatch(/A{20}|B{20}/);
    expect(g.marks).toHaveLength(1);
    expect(JSON.stringify(g.marks)).not.toMatch(/A{20}|B{20}/);
  });

  it("a 403 saying the account is suspended on the cancel: GIT_TOKEN cancels nothing", async () => {
    const { hosts, asked } = client((who) => (who === "ci" ? { status: 403, message: SUSPENDED.said } : { status: 200, message: "" }));
    const cancel = (token: string): Promise<CancelAnswer> => hosts.cancelRuns(cfg, token, "abc");
    const r = await withActionsToken({ cfg, token: mainToken, actionsToken: ciToken, pause: fakeGate().gate }, cancel, (a) => a.still === 0, (a) => (a.status !== undefined ? { status: a.status, said: a.said ?? a.refused ?? "" } : null));
    expect(asked.every((a) => a.startsWith("ci "))).toBe(true);
    expect(asked.some((a) => a.startsWith("main "))).toBe(false);
    expect(r.paused?.said).toContain("suspended");
  });

  it("a 403 about the permission on the cancel: GIT_TOKEN cancels what the second account could not (BOS-2345)", async () => {
    const { hosts, asked } = client((who, url) => (who === "ci" && new URL(url).pathname.endsWith("/cancel") ? { status: 403, message: NO_PERMISSION.said } : { status: 200, message: "" }));
    const cancel = (token: string): Promise<CancelAnswer> => hosts.cancelRuns(cfg, token, "abc");
    const r = await withActionsToken({ cfg, token: mainToken, actionsToken: ciToken, pause: fakeGate().gate }, cancel, (a) => a.still === 0, (a) => (a.status !== undefined ? { status: a.status, said: a.said ?? a.refused ?? "" } : null));
    expect(asked.some((a) => a.startsWith("main "))).toBe(true);
    expect(r.paused).toBeUndefined();
  });

  it("BOS-4265: a cancel that could not read the runs keeps those words for the record and is not read as a suspension", async () => {
    const hosts = gitHostService({
      fetch: (async (_url: string, init: RequestInit) => {
        if (String((init.headers as Record<string, string>).authorization) === `Bearer ${ciToken}`) throw new TypeError("fetch failed");
        return new Response(JSON.stringify({ workflow_runs: [] }), { status: 200 });
      }) as typeof fetch,
    });
    const g = fakeGate();
    const cancel = (token: string): Promise<CancelAnswer> => hosts.cancelRuns(cfg, token, "abc");
    const r = await withActionsToken({ cfg, token: mainToken, actionsToken: ciToken, pause: g.gate }, cancel, (a) => a.still === 0, cancelRefusalOf, "cancel");
    expect(g.fallbacks).toEqual([{ refusal: { status: undefined, said: "couldn't read the runs on abc (no answer)" }, what: "cancel" }]);
    expect(r.paused).toBeUndefined();
    expect(g.marks).toHaveLength(0);
    expect(r.got?.still).toBe(0);
  });
});
