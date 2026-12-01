// BOS-3190 (row 120 of the untested-helpers list): direct tests for TEMP_DELETE in explain.ts. It is the safety
// rule that lets a temp-file cleanup be allowed without asking, so it must accept exactly a plain
// rm/rmdir/unlink whose only targets are single entries directly in /tmp — and reject everything that
// could reach outside /tmp or mean something else (BOS-165).
import { describe, expect, it } from "vitest";
import { TEMP_DELETE } from "../src/explain.js";

describe("TEMP_DELETE accepts a plain delete of entries directly in /tmp", () => {
  it.each([
    "rm /tmp/x",
    "rm -f /tmp/x",
    "rm -rf /tmp/build",
    "rm -r -f /tmp/a",
    "rm -- /tmp/a",
    "rm /tmp/a /tmp/b",
    "rmdir /tmp/empty",
    "unlink /tmp/link",
    "rm -rf /tmp/.cache",
    "rm -rf /tmp/run_1+work@host.2-3",
  ])("matches %j", (command) => {
    expect(TEMP_DELETE.test(command)).toBe(true);
  });

  it.each([
    // test-lines-ok: this is the command string under test, not a shell step the test runs
    "rm -rf /tmp/x 2>/dev/null",
    "rm -f /tmp/x > /dev/null",
    "rm -f /tmp/x 2>&1",
    "rm -rf /tmp/a /tmp/b 1>>/dev/null",
  ])("matches a delete whose output only goes to /dev/null: %j", (command) => {
    expect(TEMP_DELETE.test(command)).toBe(true);
  });
});

describe("TEMP_DELETE rejects anything that is not one plain /tmp entry", () => {
  it.each([
    ["a path that climbs back out with ..", "rm -rf /tmp/x/../y"],
    ["a glob the shell would expand", "rm -rf /tmp/*"],
    ["a trailing slash, which follows a symlink", "rm -rf /tmp/x/"],
    ["a relative path", "rm -rf relative/path"],
    ["a path deeper than one level", "rm -rf /tmp/a/b"],
    ["/tmp itself", "rm -rf /tmp"],
    ["the . entry", "rm -rf /tmp/."],
    ["the .. entry", "rm -rf /tmp/.."],
    ["a brace the shell would expand", "rm -rf /tmp/{a,b}"],
    ["a quoted path", 'rm -rf "/tmp/x"'],
    ["a home-relative path", "rm -rf ~/tmp/x"],
    ["one good target beside a bad one", "rm -rf /tmp/a /tmp/b/../c"],
    ["a delete with a second command", "rm -rf /tmp/x; rm -rf /home/y"],
  ])("rejects %s: %j", (_why, command) => {
    expect(TEMP_DELETE.test(command)).toBe(false);
  });

  it.each([
    ["ls", "ls /tmp/x"],
    ["sudo rm", "sudo rm -rf /tmp/x"],
    ["shred", "shred /tmp/x"],
    ["a bare path with no program", "/tmp/x"],
    ["rm without a space", "rm/tmp/x"],
  ])("rejects a non-rm program (%s): %j", (_why, command) => {
    expect(TEMP_DELETE.test(command)).toBe(false);
  });
});
