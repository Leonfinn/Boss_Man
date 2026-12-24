import { describe, expect, it } from "vitest";
import { confirmedWords, DEPLOYER_LEFT, LAUNCHER_LEFT, leftNames, RUNNER_LEFT, type HandEvidence, type HandLeft } from "../src/services/hand-steps-left.js";

// BOS-2783 / BOS-4512: the owner's words on a by-hand update card — which steps are still to do, and what the
// host confirmed when nothing is left.
const ev = (over: Partial<HandEvidence> = {}): HandEvidence => ({ deployer: "current", deployerCard: false, launcher: "current", runner: "not_needed", runnerCovered: false, runnerRebuilt: false, ...over });
const left = (over: Partial<HandLeft>): HandLeft => ({ deployer: false, launcher: false, runner: false, ...over });
const ALL = left({ deployer: true, launcher: true, runner: true });

describe("leftNames", () => {
  it("names no step when nothing is left", () => {
    expect(leftNames(left({}))).toEqual([]);
  });

  it("names each step alone", () => {
    expect(leftNames(left({ deployer: true }))).toEqual([DEPLOYER_LEFT]);
    expect(leftNames(left({ launcher: true }))).toEqual([LAUNCHER_LEFT]);
    expect(leftNames(left({ runner: true }))).toEqual([RUNNER_LEFT]);
  });

  it("names the deployer step, then the launcher, then the runners", () => {
    expect(leftNames(ALL)).toEqual([DEPLOYER_LEFT, LAUNCHER_LEFT, RUNNER_LEFT]);
  });
});

describe("confirmedWords", () => {
  it("confirms the deployer script when the host runs the current one", () => {
    expect(confirmedWords(ev({ deployer: "current", launcher: null, runner: null }), ALL)).toEqual(["the host runs the current deployer script", "this install has no launcher to rebuild", "this install has no runner to rebuild"]);
  });

  it("confirms nothing for the deployer when it is not current", () => {
    expect(confirmedWords(ev({ deployer: "behind", deployerCard: true, launcher: null, runner: null }), left({ deployer: true }))).toEqual([]);
    expect(confirmedWords(ev({ deployer: "unknown" }), left({ deployer: true }))).toEqual([]);
  });

  it("confirms the launcher when it was built from the update, the runners when built from the server's version", () => {
    expect(confirmedWords(ev(), left({ launcher: true, runner: true }))).toEqual(["the launcher is built from this update", "the runners are built from the version the server runs"]);
  });

  it("names the runner update as what rebuilt a launcher that could not say", () => {
    expect(confirmedWords(ev({ launcher: "unknown", runnerRebuilt: true }), left({ launcher: true }))).toEqual(["the runner update rebuilt the launcher too"]);
    expect(confirmedWords(ev({ launcher: "unknown", runnerRebuilt: false }), left({ launcher: true }))).toEqual([]);
  });

  it("says nothing about a step the card never asked for", () => {
    expect(confirmedWords(ev(), left({}))).toEqual([]);
  });

  it("confirms nothing for a step another card or a queued update only covers: the host has not confirmed it", () => {
    expect(confirmedWords(ev({ launcher: "behind", runner: "needed", runnerCovered: true }), left({ launcher: true, runner: true }))).toEqual([]);
  });
});
