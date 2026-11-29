// BOS-2947 (row 59 of the untested-helpers list): direct tests for three pure helpers used when Boss Man composes
// check/owner-facing text: which files are shell tests (ci-flake.ts), whether an owner step reads a log without
// bounding it (steps.ts), and the wake detail for a finished server or runner update (watch-triggers.ts).
import { describe, expect, it } from "vitest";
import { isShellTest } from "../src/services/ci-flake.js";
import { unboundedLogRead } from "../src/services/steps.js";
import { updateDetail } from "../src/services/watch-triggers.js";

describe("isShellTest (BOS-2758)", () => {
  it("treats a tracked *.test.sh as a shell test", () => {
    expect(isShellTest("scripts/backup-thing.test.sh")).toBe(true);
    expect(isShellTest("deploy/x-y_z.test.sh")).toBe(true);
    expect(isShellTest(".test.sh")).toBe(true);
  });

  it("does not treat vitest files or plain shell scripts as shell tests", () => {
    expect(isShellTest("apps/server/test/x.test.ts")).toBe(false);
    expect(isShellTest("apps/web/test/x.test.tsx")).toBe(false);
    expect(isShellTest("packages/shared/test/x.test.mjs")).toBe(false);
    expect(isShellTest("scripts/test-shell.sh")).toBe(false);
    expect(isShellTest("scripts/shell-tests-for-changes.sh")).toBe(false);
    expect(isShellTest("scripts/backup-thing.sh")).toBe(false);
    expect(isShellTest("")).toBe(false);
  });

  it("matches the suffix exactly, including case", () => {
    expect(isShellTest("scripts/x.test.sh ")).toBe(false);
    expect(isShellTest("scripts/x.TEST.SH")).toBe(false);
    expect(isShellTest("scripts/x.test.sh.bak")).toBe(false);
  });
});

describe("unboundedLogRead (owner-step warning)", () => {
  it.each([
    ["docker logs app", "docker logs"],
    ["docker compose logs web", "docker compose logs"],
    ["docker compose logs -f web", "follows the log"],
    ["kubectl logs pod-1", "kubectl logs"],
    ["journalctl -u boss-man", "journalctl"],
    ["journalctl", "journalctl alone"],
    ["cat /var/log/app.log", "cat of a .log file"],
    ["zcat app.log", "zcat of a .log file"],
    ["docker logs --since 1h app", "a time filter is not a length bound"],
    ["docker logs app | grep ERROR", "grep without -c is not a bound"],
  ])("flags %j (%s)", (command) => {
    expect(unboundedLogRead(command)).toBe(true);
  });

  it.each([
    ["docker logs app | tail -n 5", "tail"],
    ["docker logs app | head -5", "head"],
    ["docker logs app | wc -l", "wc"],
    ["docker logs app | uniq -c", "uniq"],
    ["docker logs app | less", "less"],
    ["docker logs app | grep -c ERROR", "grep -c"],
    ["docker logs --tail 100 app", "--tail"],
    ["docker logs --tail=100 app", "--tail="],
    ["journalctl -u boss-man --lines 50", "--lines"],
    ["journalctl -u boss-man --lines=50", "--lines="],
    ["docker logs -n 20 app", "-n N"],
    ["docker logs app > /tmp/app.log.out", "a redirect to a file"],
  ])("accepts %j as bounded (%s)", (command) => {
    expect(unboundedLogRead(command)).toBe(false);
  });

  it("ignores commands that are not log reads", () => {
    expect(unboundedLogRead("docker ps")).toBe(false);
    expect(unboundedLogRead("docker compose ps")).toBe(false);
    expect(unboundedLogRead("cat /var/log/syslog")).toBe(false);
    expect(unboundedLogRead("cat notes.txt")).toBe(false);
    expect(unboundedLogRead("ls -l")).toBe(false);
    expect(unboundedLogRead("")).toBe(false);
  });

  it("checks every line, and flags the whole command when any one line is unbounded", () => {
    expect(unboundedLogRead("docker compose ps\ndocker logs app")).toBe(true);
    expect(unboundedLogRead("docker logs app | tail -n 5\ndocker logs web")).toBe(true);
    expect(unboundedLogRead("docker logs app | tail -n 5\ndocker compose ps")).toBe(false);
    expect(unboundedLogRead("ls -l\npwd")).toBe(false);
  });
});

describe("updateDetail (wake for a finished update)", () => {
  const ended = new Date("2026-11-28T10:20:00Z");

  it("names the update, its commit, result, times and the day, with the wrap-up that was pressed", () => {
    expect(
      updateDetail({
        what: "server",
        commit: "abcdef1234567890",
        result: "succeeded",
        started: new Date("2026-11-28T10:05:00Z"),
        ended,
        wrapUpAt: new Date("2026-11-28T10:10:00Z"),
      }),
    ).toBe('server update to abcdef12 ended "succeeded" from 10:05 UTC to 10:20 UTC on 2026-11-28; a wrap-up was pressed for it (asked 10:10 UTC)');
  });

  it("says when it ended instead of a range when no start is known", () => {
    expect(
      updateDetail({ what: "runner", commit: "abcdef1234567890", result: "failed", started: null, ended, wrapUpAt: null }),
    ).toBe('runner update to abcdef12 ended "failed" at 10:20 UTC on 2026-11-28; no wrap-up was pressed for it');
  });

  it("says the commit is unknown when it is empty", () => {
    expect(updateDetail({ what: "server", commit: "", result: "succeeded", started: null, ended, wrapUpAt: null })).toBe(
      'server update to an unknown commit ended "succeeded" at 10:20 UTC on 2026-11-28; no wrap-up was pressed for it',
    );
  });

  it("keeps a commit shorter than the eight-character short form whole", () => {
    expect(updateDetail({ what: "server", commit: "abc", result: "succeeded", started: null, ended, wrapUpAt: null })).toContain("server update to abc ended");
  });

  it("quotes the recorded wrap-up lines after the wrap-up, each in brackets", () => {
    expect(
      updateDetail({
        what: "server",
        commit: "abcdef1234567890",
        result: "succeeded",
        started: new Date("2026-11-28T10:05:00Z"),
        ended,
        wrapUpAt: new Date("2026-11-28T10:10:00Z"),
        wrapLines: ["10:10 UTC: Wrap-up tied to: server update", "10:20 UTC: Wrap-up lifted (server ended)"],
      }),
    ).toBe(
      'server update to abcdef12 ended "succeeded" from 10:05 UTC to 10:20 UTC on 2026-11-28; a wrap-up was pressed for it (asked 10:10 UTC) Recorded wrap-up lines: [10:10 UTC: Wrap-up tied to: server update] [10:20 UTC: Wrap-up lifted (server ended)]',
    );
  });

  it("adds no recorded lines when none were kept, or when no wrap-up was pressed", () => {
    const base = { what: "server" as const, commit: "abcdef1234567890", result: "succeeded", started: null, ended };
    expect(updateDetail({ ...base, wrapUpAt: new Date("2026-11-28T10:10:00Z"), wrapLines: [] })).not.toContain("Recorded wrap-up lines");
    expect(updateDetail({ ...base, wrapUpAt: null, wrapLines: ["10:10 UTC: Wrap-up tied to: server update"] })).not.toContain("Recorded wrap-up lines");
    expect(updateDetail({ ...base, wrapUpAt: null, wrapLines: ["10:10 UTC: Wrap-up tied to: server update"] })).toContain("no wrap-up was pressed for it");
  });
});
