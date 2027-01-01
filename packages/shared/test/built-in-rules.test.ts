import { describe, expect, it } from "vitest";
import { BUILT_IN_RULES } from "../src/built-in-rules.js";
import { ASK_FOR_ADDRESS, NO_ROUTE_TO_HOST } from "../src/permission-words.mjs";

// BOS-754 / QA BOS-821. The server tests check that a run's prompt contains these lines, but
// `toContain(rules.join("\n"))` also passes when the list is empty, so the rules are pinned here.
describe("built-in rules", () => {
  const text = BUILT_IN_RULES.join("\n");

  it("has a heading and the six rules", () => {
    expect(BUILT_IN_RULES).toHaveLength(7);
    expect(BUILT_IN_RULES[0]).toMatch(/built-in rules/i);
    expect(BUILT_IN_RULES.slice(1).every((l) => l.startsWith("- "))).toBe(true);
  });

  it("tells agents what No route to host means on a guarded runner and how to ask for an address (BOS-4438)", () => {
    expect(text).toContain(NO_ROUTE_TO_HOST);
    // A listed address can still be unreachable, so the rule must not blame the guard alone.
    expect(text).toMatch(/An allowed host can also be unreachable/);
    expect(text).toContain(ASK_FOR_ADDRESS);
    expect(text).toMatch(/decision card/);
    expect(text).toMatch(/If it’s SSH, include what you could reach through that machine/);
    expect(text).toMatch(/the host, the port and what the connection would let you reach/);
  });

  it("forbids writing a token, key or password anywhere", () => {
    expect(text).toMatch(/Never write a token, key or password/);
  });

  it("forbids calling the /mcp endpoint by hand and says to stop when the tools are missing", () => {
    expect(text).toMatch(/Never call Boss Man's \/mcp endpoint by hand/);
    expect(text).toMatch(/tools are missing, stop/);
  });

  it("tells the agent to change files with its edit tools, not shell one-liners", () => {
    expect(text).toMatch(/file edit and write tools/);
    expect(text).toMatch(/sed -i/);
  });

  it("tells the agent to run scripts by a literal path or $BOSSMAN_SCRATCH, not a variable it set, and says when $BOSSMAN_SCRATCH isn't readable", () => {
    expect(text).toMatch(/literal path or `\$BOSSMAN_SCRATCH\/…`, never through a variable you set yourself/);
    expect(text).toMatch(/`\$BOSSMAN_SCRATCH\/…` is only readable in a plain command on its own/);
    expect(text).toMatch(/full path out instead/);
  });

  // BOS-4035: six HolidayHours delete cards (5 from reviewers) were a probe file removed in the same command as a
  // script, an archive or a read. Those combined deletes stay owner-only (working-copy-routes.test.ts), so the
  // fix is to stop agents making the delete: probes live in scratch, and a delete that must happen runs alone.
  it("tells agents to keep throwaway probes in scratch, not delete them beside other commands", () => {
    expect(text).toMatch(/throwaway probe and test scripts in `\$BOSSMAN_SCRATCH`, not in the project folder or a review copy/);
    expect(text).toMatch(/leave them there/);
    expect(text).toMatch(/a delete mixed with running something is a card the owner has to answer/);
    expect(text).toMatch(/If you must delete, do it as one command on its own, never in the same command as a script, an archive or a read/);
    // Freddy's round-1 note: "leave them there" must not read as a ban on deleting scratch clones.
    expect(text).toMatch(/probe files only: clean up a scratch clone as you are told elsewhere/);
  });

  it("stays short and generic: no company, host or path names", () => {
    // 1900 covers the six rules and the fuller network-guard guidance without letting the prompt grow freely.
    expect(text.length).toBeLessThan(1900);
    expect(text).not.toMatch(/\/home\/|\/tmp\/|github\.com|192\.168/);
  });
});
