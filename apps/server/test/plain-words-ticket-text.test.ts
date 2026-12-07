// BOS-3646 (T6 of the plain-words sweep): text Boss Man writes on tickets, notices, cards and owner refusals carries no
// internal ticket or decision number typed into the source ("(BOS-2934)", "(DR-080)"). On anyone else's Boss Man those
// point at nothing. A reference built from a ticket's own number (`${ref}`) is not a typed number and stays allowed.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { readNumberedVerdicts, readVerdicts, unreportedAfterMerge } from "@boss-man/shared";
import { OLD_WATCH_NOT_OBSERVED, RUNNER_BLIND_CLOSED } from "../src/services/event-check-end.js";
import { FOLLOW_UP_FOOTER, isFollowUpBody } from "../src/services/hand-offs.js";

const SERVICES = path.join(__dirname, "..", "src", "services");
const FILES = ["event-check-end.ts", "hand-offs.ts", "after-merge-check-tickets.ts", "merge-ci-step.ts", "merge-status.ts", "watching-state.ts", "review-ctx.ts", "stuck-ledger.ts"];

/**
 * The source with its comments blanked (newlines kept, so a line number still points at the line). A block comment is
 * "/* ... *\/"; a line comment is "//" at the start of a line or after a space. None of the eight files holds "/*" or " //"
 * inside a string (the "the scan sees ..." test below and the hit list both break if one starts to).
 */
function withoutComments(src: string): string {
  const blank = (m: string) => m.replace(/[^\n]/g, " ");
  return src.replace(/\/\*[\s\S]*?\*\//g, blank).replace(/(^|[\s;{}(),])\/\/.*$/gm, (m, lead: string) => lead + blank(m.slice(lead.length)));
}

/**
 * Lines of the eight files, comments left out, that may hold a typed "BOS-" or "DR-" number. These few are text an agent reads
 * in a tool's reply or help (not written on a ticket, a card or a notice the owner reads), so they keep their numbers.
 */
const AGENT_TOOL_TEXT: Array<{ file: string; has: string; why: string }> = [
  { file: "hand-offs.ts", has: "export const EDGE_CASE_REVIEW_LINE", why: "the review instruction an agent reads in its prompt" },
  { file: "hand-offs.ts", has: "export const FOLLOW_UP_HELP", why: "the help text of the set_ticket_state followUps argument" },
  { file: "hand-offs.ts", has: "A follow-up criterion is a before-merge check, but it reads as one", why: "a tool refusal to the agent" },
  { file: "hand-offs.ts", has: "names a known edge case or limitation", why: "a tool refusal to the agent" },
];

describe("BOS-3646: no typed ticket or decision number in text written to tickets, notices, cards or owner refusals", () => {
  const hits = FILES.flatMap((file) =>
    withoutComments(readFileSync(path.join(SERVICES, file), "utf8"))
      .split("\n")
      .flatMap((line, i) => (/\b(?:BOS|DR)-\d+/.test(line) && !AGENT_TOOL_TEXT.some((a) => a.file === file && line.includes(a.has)) ? [`${file}:${i + 1}: ${line.trim().slice(0, 140)}`] : [])),
  );

  it("finds none in the eight files", () => {
    expect(hits).toEqual([]);
  });

  it("the scan sees a number in a string, a template and after a ${…}, and none in a comment", () => {
    const code = withoutComments(["// BOS-1 in a comment", "/* DR-2 in a block */", 'const a = "kept (BOS-3)"; // BOS-4 after code', "const b = `x ${n} (DR-4)`;", "/**", " * BOS-5 in a doc", " */", "const c = `${f({ k: 1 })} (BOS-6)`;"].join("\n"));
    expect(code.split("\n").map((l) => /\b(?:BOS|DR)-\d+/.test(l))).toEqual([false, false, true, true, false, false, false, true]);
  });

  it("every allowed agent line still exists, so the list cannot go stale", () => {
    for (const a of AGENT_TOOL_TEXT) expect(withoutComments(readFileSync(path.join(SERVICES, a.file), "utf8")), a.why).toContain(a.has);
  });
});

describe("BOS-3646: a result line written before the wording changed still counts", () => {
  // The two lines as Boss Man wrote them until BOS-3646; tickets closed earlier keep them in their state notes.
  const OLD_LINES = ["not observed before the watch ended and covered by the merged tests (BOS-2934)", "not observable from the runner and covered by the merged tests (BOS-2934)"];
  const NEW_LINES = [OLD_WATCH_NOT_OBSERVED, RUNNER_BLIND_CLOSED];
  const CRITERIA = [{ text: "Health check returns 200" }, { text: "On the next failed update, the card says who is looking into it", after: "merge" as const }];

  it("assign_ticket's check for a follow-up Boss Man opened takes the old footer and the new one", () => {
    const old = "**Why:** x\n\nOpened by Boss Man from the closing ticket's followUps (BOS-1361).\nNot put under a feature (BOS-2682): a delivered feature is baselined.";
    expect(isFollowUpBody(old)).toBe(true);
    expect(isFollowUpBody(`**Why:** x\n\n${FOLLOW_UP_FOOTER}\nNot under a feature.`)).toBe(true);
    expect(isFollowUpBody("An ordinary ticket body.")).toBe(false);
    expect(isFollowUpBody(null)).toBe(false);
  });

  it("the new lines carry no number and read as the plan says", () => {
    expect(NEW_LINES).toEqual(["not seen before the watch ended; the merged tests cover it", "can't be seen from the runner; the merged tests cover it"]);
  });

  it.each([0, 1])("every reader of a result line takes the old and the new wording alike (pair %i)", (k) => {
    for (const line of [OLD_LINES[k]!, NEW_LINES[k]!]) {
      const note = `1 pass\n2 pass: ${line}`;
      // The numbered read (check-ticket close, event-check-end), the word read (the ticket's own criteria) and the unreported list (closing a build).
      expect(readNumberedVerdicts(2, note)).toEqual(["pass", "pass"]);
      expect(readVerdicts(CRITERIA as never, note).map((r) => r.verdict)).toEqual(["pass", "pass"]);
      expect(unreportedAfterMerge(CRITERIA as never, note)).toEqual([]);
    }
  });
});
