import { describe, expect, it } from "vitest";
import { GitHostError, readFailureLog } from "../src/services/git-hosts.js";

const cfg = (kind: "github" | "gitea") => ({ kind, apiBase: "https://host/api", owner: "leon", repo: "site" });
const never = async () => {
  throw new Error("read() should not have been called");
};

describe("readFailureLog: what a failed job's log says, or why it can't be had (BOS-1667)", () => {
  it("gives its own unreadable reason for a non-GitHub host, without reading the log", async () => {
    const out = await readFailureLog(cfg("gitea"), 7, never);
    expect(out.readable).toBe(false);
    expect(out.lines).toEqual(["(The job log isn't available from this git host; Boss Man can only read job logs on GitHub.)"]);
  });

  it("gives its own unreadable reason when no job ran, without reading the log", async () => {
    const out = await readFailureLog(cfg("github"), 0, never);
    expect(out.readable).toBe(false);
    expect(out.lines).toEqual(["(No job ran, so there is no job log.)"]);
  });

  it("says the log was empty when the read gives nothing usable", async () => {
    const out = await readFailureLog(cfg("github"), 7, async () => "  \n\t\n");
    expect(out.readable).toBe(false);
    expect(out.lines).toEqual(["(The job log was empty.)"]);
  });

  it("gives the error lines, then the end of the log, for a real log", async () => {
    const log = ["npm test", "PASS a.test.ts", "FAIL b.test.ts > adds one", "Error: expected 2 to be 3", "done"].join("\n");
    const out = await readFailureLog(cfg("github"), 7, async () => log);
    expect(out.readable).toBe(true);
    expect(out.lines).toEqual([
      "FAIL b.test.ts > adds one",
      "Error: expected 2 to be 3",
      "… end of the log:",
      "npm test",
      "PASS a.test.ts",
      "done",
    ]);
  });

  it("names a token refusal for 401 and 403", async () => {
    for (const status of [401, 403]) {
      const out = await readFailureLog(cfg("github"), 7, async () => {
        throw new GitHostError(status, "nope");
      });
      expect(out.readable).toBe(false);
      expect(out.lines).toEqual(["(The job log couldn't be read: the git token isn't allowed to read job logs. Open the job link above.)"]);
    }
  });

  it("names an expired or deleted log for 404 and 410", async () => {
    for (const status of [404, 410]) {
      const out = await readFailureLog(cfg("github"), 7, async () => {
        throw new GitHostError(status, "gone");
      });
      expect(out.readable).toBe(false);
      expect(out.lines).toEqual(["(The job log couldn't be read: GitHub no longer has it (logs expire, or the job was deleted). Open the job link above.)"]);
    }
  });

  it("names a log that is too large for 413", async () => {
    const out = await readFailureLog(cfg("github"), 7, async () => {
      throw new GitHostError(413, "too big");
    });
    expect(out.readable).toBe(false);
    expect(out.lines).toEqual(["(The job log couldn't be read: it is too large to read. Open the job link above.)"]);
  });

  it("names GitHub's own answer for any other error, cut short", async () => {
    const out = await readFailureLog(cfg("github"), 7, async () => {
      throw new Error("socket hang up");
    });
    expect(out.readable).toBe(false);
    expect(out.lines).toEqual(["(The job log couldn't be read: GitHub's answer couldn't be read (socket hang up). Open the job link above.)"]);
  });

  it("names GitHub's answer for a non-Error rejection too", async () => {
    const out = await readFailureLog(cfg("github"), 7, async () => {
      throw "plain string";
    });
    expect(out.readable).toBe(false);
    expect(out.lines).toEqual(["(The job log couldn't be read: GitHub's answer couldn't be read (plain string). Open the job link above.)"]);
  });
});
