import { describe, expect, it } from "vitest";
import { cleanupScope } from "../src/explain.js";
import { evaluatePermission, SCRATCH_RULE, TEMP_CLEANUP_RULE, WORKING_COPY_RULE } from "../src/policy.js";

// BOS-4035 (follow-up of BOS-4028, the six HolidayHours `rm -f` cards of 4 Dec). The fix was one built-in rule line
// (built-in-rules.ts), not a routing change, so these tests PASS on the code before it. They pin today's routes so
// a later change cannot loosen them: a delete beside a script, an archive, a `cd` or a read stays with the owner.
//
// The "review copy" half of the matrix is the server's: a review run gets no run.workspace record, so a delete the
// rules send to the CEO goes to the owner instead (apps/server/test/temp-cleanup.test.ts, "goes to the owner as
// before when Boss Man can't tell the run has a checkout"). Here, "owner" means the rules never offer the CEO
// the delete, which holds in a review copy and a developer checkout alike.
const exec = (command: string) => ({ title: command, kind: "execute", rawInput: { command } });
const route = (c: string) => evaluatePermission(exec(c), []);
const OWNER_RULE = "Destructive commands go to the owner";

const owner = (c: string) => {
  expect(route(c), c).toEqual({ outcome: "owner", rule: OWNER_RULE, position: 3 });
  expect(cleanupScope(c), c).toBeNull();
};

describe("a delete beside other commands stays with the owner (BOS-4035)", () => {
  it("a lone delete of a plain file in the checkout goes to the CEO first (the server sends it to the owner in a review copy)", () => {
    expect(route("rm -f probe.mjs")).toMatchObject({ outcome: "ceo", rule: WORKING_COPY_RULE });
    expect(cleanupScope("rm -f probe.mjs")).toEqual({ workingCopy: ["probe.mjs"], tmp: [] });
  });

  it("node beside the delete (BOS-3901 rows 61 and 66)", () => {
    owner("node probe.mjs; rm -f probe.mjs");
    owner("node probe.mjs && rm -f probe.mjs");
    owner("rm -f probe.mjs; node probe.mjs");
  });

  it("tar, mkdir and a git archive piped to tar beside the delete (row 73)", () => {
    owner("tar xf a.tar -C rev && node x; rm -rf rev");
    owner("mkdir rev && tar xf a.tar -C rev; rm -rf rev");
    owner("git archive HEAD | tar x -C rev; rm -rf rev");
    owner("mkdir rev; rm -rf rev");
  });

  it("a cd, even to the checkout itself, beside the delete (rows 51 and 64)", () => {
    owner("cd /home/node/workspaces/tickets/abc && rm -f x");
    owner("cd workspace && rm -f x");
  });

  it("a read the safe list doesn't hold, beside the delete (the likely shape of row 55)", () => {
    owner("cat notes.txt; rm -f x");
    owner("grep foo a.txt; rm -f x");
    owner("rm -f x; cat notes.txt");
  });

  it("a grep with quotes, `<` and a glob beside the delete (row 64)", () => {
    owner('grep "a</a>" public/*.html; rm -f x');
  });

  it("a read on the safe list beside the delete still goes to the CEO first", () => {
    for (const c of ["ls; rm -f x", "echo done; rm -f x", "rm -f x && pwd"]) {
      expect(route(c), c).toMatchObject({ outcome: "ceo", rule: WORKING_COPY_RULE });
    }
  });

  it("a delete in scratch, or reaching outside the checkout, goes to the owner", () => {
    owner("rm -f $BOSSMAN_SCRATCH/x");
    owner("rm -f ../x");
    owner("rm -f .git/x");
    owner("rm -f x/");
  });

  it("a lone /tmp delete is allowed without a card; run beside a script it goes to the owner", () => {
    expect(evaluatePermission(exec("rm -f /tmp/x"), [SCRATCH_RULE])).toMatchObject({ outcome: "allow", rule: SCRATCH_RULE.name });
    const c = "node /tmp/x.mjs && rm -f /tmp/x.mjs";
    expect(route(c).rule).not.toBe(WORKING_COPY_RULE);
    expect(route(c).rule).not.toBe(TEMP_CLEANUP_RULE);
    expect(route(c).outcome).toBe("owner");
    expect(evaluatePermission(exec(c), [SCRATCH_RULE]).outcome).not.toBe("allow");
  });
});
