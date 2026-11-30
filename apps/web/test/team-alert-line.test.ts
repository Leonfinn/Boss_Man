// BOS-3097 (Background lane): teamAlertLine, the one line a "Being handled by the team" row shows
// (BOS-3075), had no direct test of its own. It is pure: it only formats the values it is given.
import { describe, expect, it } from "vitest";
import { teamAlertLine } from "../src/pages/Decisions";

describe("teamAlertLine", () => {
  it("shows the alert's own owner line, trimmed, when it has one", () => {
    expect(teamAlertLine({ question: "Let Moss run a command?", ownerLine: "  Boss Man needs your answer.  " })).toBe(
      "Boss Man needs your answer.",
    );
  });

  it("ignores an owner line that is only whitespace and reads the question instead", () => {
    expect(teamAlertLine({ question: "The server is down.", ownerLine: "   " })).toBe(
      "The server is down. Nothing for you to do yet.",
    );
    expect(teamAlertLine({ question: "The server is down.", ownerLine: null })).toBe(
      "The server is down. Nothing for you to do yet.",
    );
  });

  it("collapses whitespace and keeps only the first sentence of the question", () => {
    expect(teamAlertLine({ question: "The   server\n\nis down. Then it restarted." })).toBe(
      "The server is down. Nothing for you to do yet.",
    );
  });

  it("ends the first sentence at a full stop, question mark or exclamation mark", () => {
    expect(teamAlertLine({ question: "Is the runner back? It was slow." })).toBe(
      "Is the runner back? Nothing for you to do yet.",
    );
    expect(teamAlertLine({ question: "The build failed! Someone is looking." })).toBe(
      "The build failed! Nothing for you to do yet.",
    );
  });

  it("uses the whole question when it has no sentence end yet", () => {
    expect(teamAlertLine({ question: "The runner is still starting up" })).toBe(
      "The runner is still starting up Nothing for you to do yet.",
    );
  });

  it("does not repeat a first sentence that speaks of the owner", () => {
    expect(teamAlertLine({ question: "Boss Man has told the owner. The fix is in hand." })).toBe(
      "Boss Man raised a matter for the team. Nothing for you to do yet.",
    );
    expect(teamAlertLine({ question: "The Owner must approve this?" })).toBe(
      "Boss Man raised a matter for the team. Nothing for you to do yet.",
    );
  });

  it("replaces an empty question with the neutral matter line", () => {
    expect(teamAlertLine({ question: "   " })).toBe("Boss Man raised a matter for the team. Nothing for you to do yet.");
  });
});
