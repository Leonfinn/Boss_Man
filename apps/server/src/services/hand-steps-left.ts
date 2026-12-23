// BOS-2783 / BOS-4512: a by-hand update has steps that happen outside the server: copying the host-deployer script into the
// deployer folder, rebuilding the launcher, and rebuilding the runners. The live commit says only that the server part is
// done. Each other step has its own evidence from the host, and this file turns that evidence into what is done and what is
// still to do, in the owner's words. It is pure: self-deploy.ts reads the facts.
//
// BOS-4512 (21 Dec): the card the owner follows stays open, with these words in place, until the host has confirmed every step
// it asked for. Before, the card closed when the server came up and the leftovers moved to a second card (and the launcher
// step was dropped), so the owner's own card "disappeared" half way through.

/** The host deployer script, as self-deploy.ts's deployerScriptState reads it from the host's report (BOS-990). */
export type DeployerEvidence = "current" | "behind" | "unknown" | "none";
/** The launcher image, from its label in the host's report: built from this update's commit or later, or not; null = this install has no launcher. */
export type LauncherEvidence = "current" | "behind" | "unknown" | null;
/** The runners, as runnerUpdateNeed answers (null: this install has no runner). */
export type RunnerEvidence = "needed" | "not_needed" | "unknown" | null;

export type HandEvidence = {
  deployer: DeployerEvidence;
  /** The separate "deployer script is older" card is open: that card holds the copy step already. */
  deployerCard: boolean;
  launcher: LauncherEvidence;
  runner: RunnerEvidence;
  /** A runner card is open, or a runner update is queued, waiting for the host or running: the rebuild is in hand (it rebuilds the launcher too, BOS-335). */
  runnerCovered: boolean;
  /** The runner image was built from the very commit the server runs: a runner update ran after the server reached it, and update-runner.sh rebuilds the launcher too (BOS-335). */
  runnerRebuilt: boolean;
};

/** The steps a by-hand update asked for outside the server, or the ones the host has not confirmed yet. */
export type HandLeft = { deployer: boolean; launcher: boolean; runner: boolean };
export const NOTHING_LEFT: HandLeft = { deployer: false, launcher: false, runner: false };
/** A stored `handLeft` from before the launcher step existed has no `launcher`. */
export const asHandLeft = (l: { deployer?: boolean; launcher?: boolean; runner?: boolean } | undefined | null): HandLeft => ({ deployer: !!l?.deployer, launcher: !!l?.launcher, runner: !!l?.runner });

/** `todo`: the owner has to do it. `underway`: another card or a queued update does it, and this card waits for the host to confirm it. `done`: the host confirmed. */
export type StepState = "done" | "todo" | "underway";
export type HandProgress = Partial<Record<keyof HandLeft, StepState>>;

export const DEPLOYER_LEFT = "copy the deployer script into the deployer folder";
export const LAUNCHER_LEFT = "rebuild the launcher";
export const RUNNER_LEFT = "rebuild the runners (Settings → Server and runner → Updates → Build and update runners)";
const NAMES: Record<keyof HandLeft, string> = { deployer: DEPLOYER_LEFT, launcher: LAUNCHER_LEFT, runner: RUNNER_LEFT };
const ORDER: Array<keyof HandLeft> = ["deployer", "launcher", "runner"];

/**
 * The state of each step the card asked for (`needs`), from the host's own evidence. A step counts as done only on evidence
 * that it is: the host runs the repo's deployer script, the launcher image comes from this update's commit or later, the
 * runners are built from the version the server runs. A host that can't say (an old deployer, an unrecorded image, a launcher
 * from before it reported its commit) keeps the step, so the owner marks it done. A step that another open card or a queued
 * update holds is `underway`: not listed as something to run, but the card still waits for the host to confirm it.
 */
export function handProgress(e: HandEvidence, needs: HandLeft): HandProgress {
  const out: HandProgress = {};
  if (needs.deployer) out.deployer = e.deployer === "current" ? "done" : e.deployerCard ? "underway" : "todo";
  // The launcher is done when its image comes from this update, when this install has none, or (for a launcher that can't say, built
  // before it carried the label) when a runner update finished after the server reached the commit: that rebuilds the launcher too.
  if (needs.launcher) out.launcher = e.launcher === null || e.launcher === "current" || (e.launcher === "unknown" && e.runnerRebuilt) ? "done" : e.runnerCovered ? "underway" : "todo";
  if (needs.runner) out.runner = e.runner === null || e.runner === "not_needed" ? "done" : e.runnerCovered ? "underway" : "todo";
  return out;
}

/** The steps the host has not confirmed yet (to do or under way): the card stays open while any is left. */
export function handStepsLeft(e: HandEvidence, needs: HandLeft): HandLeft {
  const p = handProgress(e, needs);
  return { deployer: !!p.deployer && p.deployer !== "done", launcher: !!p.launcher && p.launcher !== "done", runner: !!p.runner && p.runner !== "done" };
}

export const anyLeft = (l: HandLeft) => l.deployer || l.launcher || l.runner;

/** The steps still to do, by name. */
export function leftNames(l: HandLeft): string[] {
  return ORDER.filter((k) => l[k]).map((k) => NAMES[k]);
}

/** The steps of `p` in a state, by name. */
const named = (p: HandProgress, state: StepState) => ORDER.filter((k) => p[k] === state).map((k) => NAMES[k]);

/** What the evidence confirms, in plain words, for a card closing with nothing left. */
export function confirmedWords(e: HandEvidence, needs: HandLeft): string[] {
  const out: string[] = [];
  if (needs.deployer && e.deployer === "current") out.push("the host runs the current deployer script");
  if (needs.launcher && (e.launcher === "current" || e.launcher === null)) out.push(e.launcher === null ? "this install has no launcher to rebuild" : "the launcher is built from this update");
  else if (needs.launcher && e.launcher === "unknown" && e.runnerRebuilt) out.push("the runner update rebuilt the launcher too");
  if (needs.runner && (e.runner === "not_needed" || e.runner === null)) out.push(e.runner === null ? "this install has no runner to rebuild" : "the runners are built from the version the server runs");
  return out;
}

/**
 * The words at the head of the by-hand update's own card once the server runs it: what is done, what is still to do, and what
 * is already under way elsewhere. The card stays until the host has confirmed all of it.
 */
export function handCardQuestion(live: string, p: HandProgress, label: string): string {
  const todo = named(p, "todo");
  const under = named(p, "underway");
  const done = ["the server runs it", ...named(p, "done")];
  const parts = [
    `${label}: the server already runs ${live}.`,
    `Done so far: ${done.join("; ")}.`,
    ...(todo.length ? [`Still to do: ${todo.join("; and ")}.`] : []),
    ...(under.length ? [`Already under way on its own card or in the queue, and this card waits for the host to confirm it: ${under.join("; and ")}.`] : []),
    `This card stays until the host has confirmed every step and then closes by itself. If you have just done one, give it a couple of minutes.`,
  ];
  return parts.join(" ");
}

/**
 * The sentence a closing approval card's notice carries in place of "You don't need to finish these steps": the steps still to do
 * and the card that holds them, or that nothing is left and what the host confirmed.
 */
export function leftSentence(l: HandLeft, e: HandEvidence, needs: HandLeft, cardLabel: string | null): string {
  const names = leftNames(l);
  if (names.length) {
    const where = cardLabel ? ` They are on the card "${cardLabel}", which stays open and closes by itself once the host confirms them.` : "";
    return `The server part is done, but ${names.length === 1 ? "one step is" : `${names.length === 2 ? "two" : "three"} steps are`} still to do: ${names.join("; and ")}.${where}`;
  }
  const done = confirmedWords(e, needs);
  return `Nothing else is left to do${done.length ? `: ${done.join(", and ")}` : ""}.`;
}

/**
 * The line a newer one-click deploy card carries while a by-hand update's steps are still to do. A good automatic deploy
 * copies the deployer script in by itself (BOS-1588: host-deployer.sh and deploy.sh run install-deployer.sh after a good
 * deploy; a hand-apply's rebuild-live.sh does not), so that step is done by this card; the launcher and runner rebuilds never are
 * (Build and update runners does both, scripts/update-runner.sh).
 */
export function newerCardLine(l: HandLeft, cardLabel: string): string {
  const parts: string[] = [];
  if (l.deployer) parts.push("The host still runs the old deployer script; this deploy copies the new one in by itself once it succeeds.");
  if (l.launcher || l.runner) {
    const what = l.launcher && l.runner ? "The launcher and the runners still need rebuilding" : l.launcher ? "The launcher still needs rebuilding" : "The runners still need rebuilding";
    parts.push(`${what}, which this deploy doesn't do: see the card "${cardLabel}".`);
  }
  return `Left over from the last by-hand update: ${parts.join(" ")}`;
}

/** The card's own line when the deployer copy is left: the next good automatic deploy does it too (BOS-1588). */
export const DEPLOYER_BY_DEPLOY = "The next automatic server update also copies the deployer script in by itself once it succeeds, so if one is waiting you can approve that instead of copying by hand.";
