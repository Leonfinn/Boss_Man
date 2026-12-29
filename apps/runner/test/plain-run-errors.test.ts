// BOS-3771 (plain-words sweep part 2, P5: R2 to R10, R13, R15): the reasons the runner gives when a run fails are shown on
// the Runs page, so each starts with a plain sentence (what happened, what to do) and keeps the raw reason only after
// "Details:". Each case also checks the old wording is gone. The raw reason must stay in the text: the server's
// run-error-retry classes a run's error from it ("fetch failed", a 5xx, "connection closed" are resumed by themselves).
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PlainGitError } from "../src/git-config-guard.js";
import { agentSettingsError, couldNotStartAgent, defaultBin, opencodeEnv, secretsLoadError, sessionError, SessionManager, skillsSetupError, withDetails, writeSkills } from "../src/session-manager.js";
import { Workspaces } from "../src/workspace.js";

/** Words the sweep found in owner-facing runner reasons; none may come before a plain sentence (criterion 2). */
const JARGON = /BOS-\d+|DR-\d+|worktree|\bACP\b|\bMCP\b|\bpack\b|\bnpm\b|HTTP \d{3}/;
/** The part of a reason the owner reads first: everything before "Details:". */
const plainPart = (text: string) => text.split(" Details: ")[0]!;
const thrown = (fn: () => unknown) => {
  try {
    fn();
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error("expected a throw");
};
const thrownError = (fn: () => unknown): unknown => {
  try {
    fn();
  } catch (err) {
    return err;
  }
  throw new Error("expected a throw");
};

describe("R2: the company's keys couldn't be loaded", () => {
  it("says the server didn't answer, keeps the raw 502 under Details, and drops the old wording", () => {
    const text = secretsLoadError(new Error("HTTP 502"));
    expect(text).toBe(
      "This run didn't start because Boss Man's server didn't answer when the runner asked for the company's keys. Nothing is wrong with the ticket. Details: Error: HTTP 502",
    );
    // Review round 2: the runner can't promise a retry; the server resumes only the faults it knows to pass by themselves.
    expect(text).not.toContain("tries again");
    expect(text).not.toContain("Couldn't load the company's secrets");
    expect(plainPart(text)).not.toMatch(JARGON);
  });

  it("a refusal (4xx) is told apart from no answer", () => {
    expect(plainPart(secretsLoadError(new Error("HTTP 403")))).toBe("This run didn't start because Boss Man's server refused to give the runner the company's keys.");
  });
});

describe("R6: the agent's program couldn't start", () => {
  it("names the program in plain words and says how to get it back", () => {
    const text = couldNotStartAgent("claude", "not found");
    expect(text).toBe(
      "The agent's program (Claude Code) couldn't be started on this runner, so the run didn't start. Update the runner: Settings → Server and runner → Updates → Build and update runners. Details: claude-code-acp: not found.",
    );
    expect(text).not.toMatch(/^Couldn't start claude-code-acp/);
    expect(plainPart(text)).not.toMatch(JARGON);
  });

  it("a lost connection to the agent says the program stopped; other errors pass through untouched", () => {
    const text = sessionError("claude", "ACP connection closed");
    expect(text).toBe("Claude Code, the program the agent runs in, stopped unexpectedly before the run finished. Details: ACP connection closed");
    expect(plainPart(text)).not.toMatch(JARGON);
    // A provider's own refusal is read by the server word for word (usage limits, sign-in): never reworded.
    expect(sessionError("claude", "You've hit your 5-hour limit")).toBe("You've hit your 5-hour limit");
  });

  it("keeps the error code where the check retry looks for it (EAGAIN)", () => {
    expect(couldNotStartAgent("opencode", "spawn failed (EAGAIN)")).toMatch(/Details: opencode: spawn failed \(EAGAIN\)\.$/);
  });

  it("a passing start failure (EAGAIN on a busy runner) says run it again, not rebuild the runners", () => {
    const text = couldNotStartAgent("opencode", "spawn failed (EAGAIN)");
    expect(plainPart(text)).toBe("The agent's program (OpenCode) couldn't be started on this runner, so the run didn't start. The runner may have been busy or short of memory just then: run it again.");
    expect(text).not.toContain("Build and update runners");
    // Not allowed to run is fixed by an update, like not found.
    expect(couldNotStartAgent("codex", "not allowed to run")).toContain("Build and update runners");
  });
});

describe("R7: Claude isn't installed / no program for an agent kind", () => {
  it("Claude missing says why the run didn't start without the old Reconnect runner or internet sentences; no pack or npm", () => {
    const text = thrown(() => defaultBin("claude"));
    expect(plainPart(text)).toBe("Claude Code, the program this agent runs on, isn't installed yet, so the run didn't start. Open the Dashboard. If a red bar there says your agents can't start, do what it says. If there is no red bar, Boss Man may still be installing Claude Code: wait 15 minutes, then try again.");
    expect(text).not.toContain("Reconnect runner");
    expect(text).not.toContain("It needs this host to reach the internet");
    // Restart only restarts the container; the install runs when the runner is made again.
    expect(text).not.toContain("Press Restart");
    expect(text).not.toContain("there's no ready Claude pack yet (the runner installs it on first start");
    expect(plainPart(text)).not.toMatch(JARGON);
  });

  it("an unknown agent kind says what to change", () => {
    const text = thrown(() => defaultBin("nosuch"));
    expect(plainPart(text)).toBe('This runner can\'t start "nosuch" agents, so the run didn\'t start. Choose another harness (the program the agent runs in) for this agent.');
    expect(text).not.toMatch(/^No ACP adapter/);
  });
});

describe("R9: the agent's skills", () => {
  it("a skill with a file outside its folder is named and refused in plain words", () => {
    const text = thrown(() => writeSkills(mkdtempSync(path.join(tmpdir(), "bm-plain-skills-")), [{ name: "evil", files: [{ path: "../../x.txt", content: "eA==" }] }] as never));
    expect(text).toBe('The skill "evil" has a file outside its own folder, so it was refused. Details: ../../x.txt');
    expect(text).not.toMatch(/^skill evil has a file outside its folder/);
  });

  it("a refused skill keeps its own plain words as the run's reason", () => {
    let err: unknown;
    try {
      writeSkills(mkdtempSync(path.join(tmpdir(), "bm-plain-skills-")), [{ name: "evil", files: [{ path: "../../x.txt", content: "eA==" }] }] as never);
    } catch (e) {
      err = e;
    }
    expect(skillsSetupError(err)).toBe('This run didn\'t start because the agent\'s skills couldn\'t be set up. The skill "evil" has a file outside its own folder, so it was refused. Details: ../../x.txt');
  });

  // Review round 3 (Freddy): any other fault (a full disk, a read-only folder; here a file where the folder goes) put the
  // raw errno and the runner's host path right after the plain sentence.
  it("a folder the runner can't write: plain sentence first, raw reason only under Details, no host path", () => {
    const blocked = path.join(mkdtempSync(path.join(tmpdir(), "bm-plain-skills-")), "not-a-folder");
    writeFileSync(blocked, "x");
    let err: unknown;
    try {
      writeSkills(path.join(blocked, "run"), [{ name: "ok", files: [{ path: "SKILL.md", content: "eA==" }] }] as never);
    } catch (e) {
      err = e;
    }
    const text = skillsSetupError(err);
    expect(plainPart(text)).toBe("This run didn't start because the runner couldn't write the agent's skills to its disk. Restart the runner and run again; if it happens again, the runner's disk may be full.");
    expect(text.split(" Details: ")[1]).toMatch(/^ENOTDIR: not a directory, [a-z]+$/);
    expect(text).not.toContain(blocked);
    expect(plainPart(text)).not.toMatch(JARGON);
    expect(text).not.toMatch(/skills couldn't be set up\. ENOTDIR/);
  });
});

describe("R10: the OpenCode settings text", () => {
  it("says what is wrong and where to fix it, without the secret's value", () => {
    const text = thrown(() => opencodeEnv('{"apiKey":"sk-secret"', "ask"));
    expect(text).toBe("The OpenCode settings text isn't valid, so OpenCode couldn't start. Fix the OPENCODE_CONFIG_CONTENT entry in Settings → Secrets (it must be JSON) and run again.");
    expect(text).not.toBe("OPENCODE_CONFIG_CONTENT isn't valid JSON.");
    expect(text).not.toContain("sk-secret");
    expect(agentSettingsError(thrownError(() => opencodeEnv("{", "ask")))).toBe(text);
  });

  it("any other launch-settings fault (a bad CODEX_CONFIG on the runner) gets a plain sentence before the raw error", () => {
    const text = agentSettingsError(thrownError(() => JSON.parse("{")));
    expect(plainPart(text)).toBe("This run didn't start because the agent's settings couldn't be read.");
    expect(text).toMatch(/ Details: .*JSON/);
  });
});

describe("R15: a runner that can't test the token", () => {
  it("says the runner is too old and how to update it", () => {
    const replies: unknown[] = [];
    const manager = new SessionManager({ mcpUrl: "http://127.0.0.1:9/mcp", baseEnv: {}, resolveEnv: async () => ({}), emit: () => undefined, reply: (_id: string, body: unknown) => replies.push(body) } as never);
    manager.handle({ type: "credential.check", requestId: "q1" } as never);
    expect(replies).toEqual([{ ok: false, error: "This runner is too old to test the token. Update the runner: Settings → Server and runner → Updates → Build and update runners." }]);
    expect(JSON.stringify(replies)).not.toContain("can't run credential checks");
    manager.shutdown();
  });
});

describe("withDetails", () => {
  it("adds Details only when there is a raw reason", () => {
    expect(withDetails("Plain.", "raw")).toBe("Plain. Details: raw");
    expect(withDetails("Plain.", "  ")).toBe("Plain.");
    expect(withDetails("Plain.")).toBe("Plain.");
  });
});

describe("R3, R4, R13: the ticket's working copy and the check's commit", () => {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).trim();
  const ids = { project: "33333333-3333-4333-8333-333333333333", a: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" };
  const setup = async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bm-plain-remote-"));
    git(dir, "init", "-q", "-b", "main");
    writeFileSync(path.join(dir, "README.md"), "v1\n");
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "v1");
    const ws = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-plain-root-")));
    const spec = { projectId: ids.project, ticketId: ids.a, repoUrl: dir, baseRef: "main" };
    const w = await ws.ensure(spec);
    return { ws, spec, w };
  };

  it("R3: a copy with a planted commondir is called damaged, with the next step, and no ticket number", async () => {
    const { ws, spec, w } = await setup();
    writeFileSync(path.join(w.path, ".git", "commondir"), "/elsewhere\n");
    const err = await ws.diff(spec).then(() => null, (e: Error) => e);
    expect(err).toBeInstanceOf(PlainGitError);
    expect(plainPart(err!.message)).toBe(
      "This ticket's working copy on the runner is damaged, so the runner won't use it. Delete the ticket's folder from the runner's workspaces and the next run makes a fresh one.",
    );
    expect(err!.message).not.toContain("BOS-332");
  });

  it("R4: an old-style copy says its work is safe and how to replace it, no worktree before Details", async () => {
    const { ws, spec, w } = await setup();
    execFileSync("rm", ["-rf", path.join(w.path, ".git")]);
    writeFileSync(path.join(w.path, ".git"), "gitdir: /somewhere/worktrees/a\n");
    const err = await ws.diff(spec).then(() => null, (e: Error) => e);
    expect(err).toBeInstanceOf(PlainGitError);
    expect(plainPart(err!.message)).not.toMatch(JARGON);
    expect(err!.message).not.toContain("which this runner no longer works on (BOS-344)");
  });

  it("R4: an old-style copy met at run start reads with one Details line, not two", async () => {
    const { ws, spec, w } = await setup();
    execFileSync("rm", ["-rf", path.join(w.path, ".git")]);
    writeFileSync(path.join(w.path, ".git"), "gitdir: /somewhere/worktrees/a\n");
    const err = await ws.ensure(spec).then(() => null, (e: Error) => e);
    // A PlainGitError is shown as it is ("This run didn't start. " + message); a plain Error would be wrapped in a second Details.
    expect(err).toBeInstanceOf(PlainGitError);
    expect(err!.message.split("Details:")).toHaveLength(2);
  });

  it("a runner fault (git asked to run outside the runner's repos) doesn't tell the owner to delete the ticket's folder", async () => {
    const { ws } = await setup();
    const outside = mkdtempSync(path.join(tmpdir(), "bm-plain-outside-"));
    const err = await (ws as unknown as { git(a: string[], o: object): Promise<string> }).git(["status"], { cwd: outside }).then(() => null, (e: Error) => e);
    expect(err).not.toBeNull();
    expect(err).not.toBeInstanceOf(PlainGitError);
    expect(err!.message).not.toContain("Delete the ticket's folder");
  });

  it("R13: a check of a commit the runner lacks says the code is not at fault, and no longer points to the runner's log", async () => {
    const { ws } = await setup();
    const err = await ws.runCommitCheck({ projectId: ids.project, jobId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", commit: "0123456789abcdef0123456789abcdef01234567" }, "true", 10_000).then(
      () => null,
      (e: Error) => e,
    );
    expect(plainPart(err!.message)).toBe("The check couldn't start because the runner doesn't have this version of the code. The code is not at fault, so the check can simply be asked for again.");
    expect(err!.message).not.toContain("the runner's log says why");
  });
});
