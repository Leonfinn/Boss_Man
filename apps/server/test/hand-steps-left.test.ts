import { describe, expect, it } from "vitest";
import { handCardQuestion, handProgress, handStepsLeft, leftSentence, newerCardLine, type HandEvidence, type HandLeft } from "../src/services/hand-steps-left.js";
import { liveNotice, newerNotice } from "../src/services/closed-notice.js";

// BOS-2783 / BOS-4512: what a by-hand update still needs outside the server, from the host's own evidence.
const ALL: HandLeft = { deployer: true, launcher: true, runner: true };
const NONE: HandLeft = { deployer: false, launcher: false, runner: false };
const ev = (over: Partial<HandEvidence> = {}): HandEvidence => ({ deployer: "current", deployerCard: false, launcher: "current", runner: "not_needed", runnerCovered: false, runnerRebuilt: false, ...over });

describe("handStepsLeft (BOS-2783, BOS-4512)", () => {
  it("keeps a step until its own evidence shows it done, whatever the live commit", () => {
    expect(handStepsLeft(ev({ deployer: "behind", launcher: "behind", runner: "needed" }), ALL)).toEqual(ALL);
    expect(handStepsLeft(ev(), ALL)).toEqual(NONE);
  });

  it("keeps a step the host can't confirm (old deployer, a launcher that reports no commit, image not placed)", () => {
    expect(handStepsLeft(ev({ deployer: "unknown", launcher: "unknown", runner: "unknown" }), ALL)).toEqual(ALL);
    expect(handStepsLeft(ev({ deployer: "none" }), ALL)).toEqual({ ...NONE, deployer: true });
  });

  it("never lists a step the hand card didn't ask for", () => {
    expect(handStepsLeft(ev({ deployer: "behind", launcher: "behind", runner: "needed" }), NONE)).toEqual(NONE);
  });

  it("a step another card or a queued update does stays left until the host confirms it (it is under way, not done)", () => {
    const e = ev({ deployer: "behind", deployerCard: true, launcher: "behind", runner: "needed", runnerCovered: true });
    expect(handStepsLeft(e, ALL)).toEqual(ALL);
    expect(handProgress(e, ALL)).toEqual({ deployer: "underway", launcher: "underway", runner: "underway" });
  });

  it("a launcher that can't say what it was built from is done once a runner update finished after the server reached the commit (it rebuilds the launcher too)", () => {
    const only: HandLeft = { ...NONE, launcher: true };
    expect(handStepsLeft(ev({ launcher: "unknown", runnerRebuilt: false }), only)).toEqual(only);
    expect(handStepsLeft(ev({ launcher: "unknown", runnerRebuilt: true }), only)).toEqual(NONE);
    // A launcher that says it is older is not closed by that: it reported, and it is behind.
    expect(handStepsLeft(ev({ launcher: "behind", runnerRebuilt: true }), only)).toEqual(only);
  });

  it("no runner or no launcher on this install: nothing to rebuild", () => {
    expect(handStepsLeft(ev({ runner: null, launcher: null }), ALL)).toEqual(NONE);
  });

  it("each step is marked on its own evidence as it arrives", () => {
    expect(handProgress(ev({ deployer: "behind", launcher: "current", runner: "needed" }), ALL)).toEqual({ deployer: "todo", launcher: "done", runner: "todo" });
    expect(handProgress(ev({ deployer: "current", launcher: "behind", runner: "not_needed" }), { ...ALL, deployer: true })).toEqual({ deployer: "done", launcher: "todo", runner: "done" });
  });
});

describe("the card's words say what is done and what is left (BOS-4512)", () => {
  it("names the steps done, to do and under way on the same card", () => {
    const p = handProgress(ev({ deployer: "current", launcher: "behind", runner: "needed", runnerCovered: true }), ALL);
    const q = handCardQuestion("bbbbbbbb", p, "Finish the by-hand update");
    expect(q).toContain("the server already runs bbbbbbbb.");
    expect(q).toContain("Done so far: the server runs it; copy the deployer script into the deployer folder.");
    expect(q).toContain("Already under way on its own card or in the queue, and this card waits for the host to confirm it: rebuild the launcher; and rebuild the runners");
    expect(q).not.toContain("Still to do");
    expect(q).toContain("This card stays until the host has confirmed every step");
  });

  it("with the launcher still to do, it is in the 'still to do' list", () => {
    const q = handCardQuestion("bbbbbbbb", handProgress(ev({ launcher: "unknown" }), { ...NONE, launcher: true }), "Finish the by-hand update");
    expect(q).toContain("Still to do: rebuild the launcher.");
    expect(q).toContain("Done so far: the server runs it.");
  });
});

describe("the closing notice and the newer card name what is left (BOS-2783)", () => {
  const now = new Date("2026-11-27T09:17:00Z");
  it("names the steps left and their card, or what the host confirmed", () => {
    expect(leftSentence({ ...NONE, deployer: true }, ev({ deployer: "behind" }), ALL, "Finish the by-hand update")).toBe(
      'The server part is done, but one step is still to do: copy the deployer script into the deployer folder. They are on the card "Finish the by-hand update", which stays open and closes by itself once the host confirms them.',
    );
    expect(leftSentence({ ...NONE, deployer: true, launcher: true }, ev({ deployer: "behind", launcher: "behind" }), ALL, "X")).toContain("two steps are still to do: copy the deployer script into the deployer folder; and rebuild the launcher.");
    expect(leftSentence(NONE, ev(), { ...NONE, deployer: true, runner: true }, null)).toBe(
      "Nothing else is left to do: the host runs the current deployer script, and the runners are built from the version the server runs.",
    );
    expect(leftSentence(NONE, ev(), ALL, null)).toContain("the launcher is built from this update");
  });

  it("liveNotice and newerNotice drop 'You don't need to finish these steps' when given what is left", () => {
    const left = { text: "The server part is done, but one step is still to do: x.", stepsLeft: true };
    const live = liveNotice({ commit: "b".repeat(40), liveAt: now, now, left });
    expect(live.text).toContain(left.text);
    expect(live.text).not.toContain("You don't need to finish these steps");
    expect(live.stepsLeft).toBe(true);
    const newer = newerNotice({ newerId: "id", label: "Deploy Boss Man", now, left });
    expect(newer.text).toContain("This card's server part is already live.");
    expect(newer.text).not.toContain("brings in everything this one did");
    // Without it, the wording is as before.
    expect(liveNotice({ commit: "b".repeat(40), liveAt: now, now }).text).toContain("You don't need to finish these steps");
    expect(liveNotice({ commit: "b".repeat(40), liveAt: now, now }).stepsLeft).toBeUndefined();
  });

  it("the newer card's line: the deploy copies the deployer script itself (BOS-1588), never rebuilds the launcher or runners", () => {
    expect(newerCardLine({ deployer: true, launcher: false, runner: true }, "Finish the by-hand update")).toBe(
      'Left over from the last by-hand update: The host still runs the old deployer script; this deploy copies the new one in by itself once it succeeds. The runners still need rebuilding, which this deploy doesn\'t do: see the card "Finish the by-hand update".',
    );
    expect(newerCardLine({ deployer: false, launcher: false, runner: true }, "X")).not.toContain("deployer");
    expect(newerCardLine({ deployer: false, launcher: true, runner: false }, "X")).toContain("The launcher still needs rebuilding, which this deploy doesn't do");
    expect(newerCardLine({ deployer: false, launcher: true, runner: true }, "X")).toContain("The launcher and the runners still need rebuilding");
  });
});
