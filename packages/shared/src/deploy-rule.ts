// BOS-3850 (ticket B of six from BOS-3847): the deploy rule. One pure function takes the saved facts and returns
// the recommended button, its Why line, and (when it says Leave it for now) when Boss Man asks again. The card
// (server deploy and by-hand update), Settings -> Updates and the tests all read this one place, so the words and
// the rule can never disagree. The four starting numbers (3 and 6 in the merge line, 8 hours, 15 changes) live
// here as named constants.
import { cleanRecommendedWhy } from "./recommended-why.js";

export const DEPLOY_RULE = {
  /** At or below this many merges in the line, the line is quiet and a deploy is worth offering (row 7). */
  quietLine: 3,
  /** A card that already says deploy only flips back to Leave it for now at this many in the line (no flip-flopping). */
  flipLeaveLine: 6,
  /** The longest a change may wait before the ceiling makes deploying worth it (row 6). */
  ceilingHours: 8,
  /** The number of changes waiting that makes deploying worth it (row 6). */
  ceilingChanges: 15,
  /** The trial every server update runs after it switches. */
  trialMinutes: 15,
} as const;

export const DEPLOY = "Deploy";
export const DEPLOY_AND_RUNNERS = "Deploy, then update runners after the trial";
export const APPROVE_HAND_APPLY = "Approve";
export const APPROVE_HAND_APPLY_AND_RUNNERS = "Approve, then update runners after the trial";
export const LEAVE_FOR_NOW = "Leave it for now";

export type DeployRuleVariant = "deploy" | "by-hand";
export type DeployRunnerNeedState = "needed" | "not_needed" | "unknown";

/** The saved facts the deploy rule reads. No field is filled by a person: every one comes from the server's records. */
export type DeployRuleFacts = {
  /** "deploy" (the one-click server card) or "by-hand" (the infra update card with its own buttons). */
  variant?: DeployRuleVariant;
  /** The instant the facts were worked out (ISO). */
  now: string;
  /** Row 1: the last server update failed and the cause isn't known yet. */
  failedUpdate?: { causeUnknown: boolean; failedAt?: string | null } | null;
  /** Row 2: live-problem fixes merged in the range. */
  liveFixes?: Array<{ ref?: string | null; symptom: string }>;
  /** Row 3: a GitHub security-alert fix rated high or critical is in the range. */
  securityFix?: { risk: "high" | "critical"; ref?: string | null } | null;
  /** Row 4: a merge-check fix that needs deploying is in the range. */
  mergeCheckFix?: { ref?: string | null; heldTickets?: number } | null;
  /** Row 5: a ticket the owner marked Priority 1 whose whole group has merged. */
  priority1?: Array<{ ref?: string | null }>;
  /** How many recorded merges are in the range. */
  changeCount: number;
  /** One small low-risk change (for the "1 small change" wording). */
  smallChange?: boolean;
  /** How many of the changes changed runner code. */
  runnerChanges?: number;
  /** When the oldest change in the range merged (ISO). */
  oldestMergedAt?: string | null;
  /** "N in the merge line": the same figure as the menu badge. */
  mergeLineCount: number;
  /** BOS-3720's runner rule: needed, not needed, or can't tell. */
  runnerNeed: DeployRunnerNeedState;
  /** The tickets that changed runner code, when known (BOS-3720's answer). */
  runnerNeedRefs?: string[];
  /** How long a deploy holds the line, in minutes; null when fewer than three updates are on record ("at least 15 minutes"). */
  deployHoldMinutes?: number | null;
  /** True when the open card already recommends a deploy, so the 6-in-line flip rule applies. */
  wasDeploying?: boolean;
};

export type DeployRuleRow = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;

export type DeployRuleResult = {
  action: "deploy" | "leave";
  /** The button text to recommend, for the card's own variant. */
  button: string;
  /** The one-line reason (at most 160 characters). */
  why: string;
  /** The second line under a Leave it for now recommendation: when Boss Man asks again. */
  asksAgain?: string;
  /** Which row of section 3 of the design page decided it. */
  row: DeployRuleRow;
};

const clockUtc = (iso: string | null | undefined): string | null => {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms);
  return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
};

const holdWords = (minutes: number | null | undefined): string => {
  if (minutes == null || !Number.isFinite(minutes)) return `at least ${DEPLOY_RULE.trialMinutes} minutes`;
  const m = Math.max(DEPLOY_RULE.trialMinutes, minutes);
  const rounded = Math.max(DEPLOY_RULE.trialMinutes, Math.round(m / 5) * 5);
  return `about ${rounded} minutes`;
};

const runnerSentence = (facts: DeployRuleFacts): string => {
  if (facts.runnerNeed === "needed") {
    const ref = facts.runnerNeedRefs?.find((r) => !!r);
    return `Runner code changed${ref ? ` (${ref})` : ""}, so the runners update by themselves after the trial.`;
  }
  if (facts.runnerNeed === "unknown") return "Boss Man can't tell whether the runners need updating, so the runners update by themselves after the trial.";
  return "";
};

const changeSummary = (facts: DeployRuleFacts): string => {
  const n = facts.changeCount;
  if (facts.smallChange && n === 1) return "1 small change";
  const runners = facts.runnerChanges ?? 0;
  const runnerPart = runners > 0 ? `, ${runners === 1 ? "one" : runners} to the runners` : "";
  return `${n} change${n === 1 ? "" : "s"}${runnerPart}`;
};

const joinRefs = (refs: string[]): string => (refs.length <= 1 ? (refs[0] ?? "") : `${refs.slice(0, -1).join(", ")} and ${refs.at(-1)}`);

const ceilingClock = (facts: DeployRuleFacts): string => {
  const nowMs = Date.parse(facts.now);
  const oldestMs = facts.oldestMergedAt ? Date.parse(facts.oldestMergedAt) : NaN;
  const base = Number.isFinite(oldestMs) ? oldestMs : Number.isFinite(nowMs) ? nowMs : Date.now();
  return clockUtc(new Date(base + DEPLOY_RULE.ceilingHours * 3_600_000).toISOString()) ?? "later";
};

const asksAgainLine = (facts: DeployRuleFacts): string =>
  `Boss Man asks again when ${DEPLOY_RULE.quietLine} or fewer are in the merge line, at once when an urgent fix merges, or by ${ceilingClock(facts)} at the latest.`;

/**
 * The deploy rule: the first row of section 3 of the design page that fits wins.
 * 1. Last update failed, cause unknown -> Leave it for now.
 * 2. Live-problem fix in the range -> Deploy.
 * 3. High/critical security fix in the range -> Deploy.
 * 4. Merge-check fix that needs deploying in the range -> Deploy.
 * 5. Priority 1 work merged -> Deploy.
 * 6. Ceiling (15 changes or oldest waited 8 hours) -> Deploy.
 * 7. Nothing urgent, 3 or fewer in the line (or already deploying and still under 6) -> Deploy.
 * 8. Nothing urgent, busy line -> Leave it for now.
 */
export function recommendDeploy(facts: DeployRuleFacts): DeployRuleResult {
  const variant = facts.variant ?? "deploy";
  const runnerNeeded = facts.runnerNeed === "needed" || facts.runnerNeed === "unknown";
  const deployButton = variant === "by-hand" ? (runnerNeeded ? APPROVE_HAND_APPLY_AND_RUNNERS : APPROVE_HAND_APPLY) : runnerNeeded ? DEPLOY_AND_RUNNERS : DEPLOY;
  const leave = (row: DeployRuleRow, why: string): DeployRuleResult => ({
    action: "leave",
    button: LEAVE_FOR_NOW,
    why: cleanRecommendedWhy(why) ?? why,
    asksAgain: asksAgainLine(facts),
    row,
  });
  const deploy = (row: DeployRuleRow, why: string): DeployRuleResult => ({
    action: "deploy",
    button: deployButton,
    why: cleanRecommendedWhy(why) ?? why,
    row,
  });
  const lineCount = facts.mergeLineCount;
  const runner = runnerSentence(facts);

  if (facts.failedUpdate?.causeUnknown) {
    const at = clockUtc(facts.failedUpdate.failedAt);
    return leave(1, `The last update failed${at ? ` at ${at}` : ""} and the cause isn't known yet.`);
  }
  const live = facts.liveFixes?.filter((f) => !!f.symptom.trim()) ?? [];
  if (live.length) {
    const first = live[0]!;
    const ref = first.ref ? ` (${first.ref})` : "";
    const base = `It holds the fix for '${first.symptom.trim()}'${ref}. ${lineCount} in the merge line wait ${holdWords(facts.deployHoldMinutes)}.`;
    return deploy(2, `${base}${runner ? ` ${runner}` : ""}`);
  }
  if (facts.securityFix) {
    const ref = facts.securityFix.ref ? ` (${facts.securityFix.ref})` : "";
    const base = `It holds a security fix rated ${facts.securityFix.risk}${ref}. ${lineCount} in the merge line wait ${holdWords(facts.deployHoldMinutes)}.`;
    return deploy(3, `${base}${runner ? ` ${runner}` : ""}`);
  }
  if (facts.mergeCheckFix) {
    const ref = facts.mergeCheckFix.ref ? ` (${facts.mergeCheckFix.ref})` : "";
    const held = facts.mergeCheckFix.heldTickets ?? 0;
    const heldPart = held > 0 ? `; ${held} ticket${held === 1 ? "" : "s"} ${held === 1 ? "is" : "are"} held until it is live` : "";
    const base = `It holds a fix to the merge check${ref}${heldPart}.`;
    return deploy(4, `${base}${runner ? ` ${runner}` : ""}`);
  }
  const priority = (facts.priority1 ?? []).map((p) => p.ref).filter((r): r is string => !!r);
  if (priority.length) {
    const base = `It holds ${joinRefs(priority)}, which you marked Priority 1.`;
    return deploy(5, `${base}${runner ? ` ${runner}` : ""}`);
  }
  const nowMs = Date.parse(facts.now);
  const oldestMs = facts.oldestMergedAt ? Date.parse(facts.oldestMergedAt) : NaN;
  const waitedMs = Number.isFinite(nowMs) && Number.isFinite(oldestMs) ? Math.max(0, nowMs - oldestMs) : 0;
  if (facts.changeCount >= DEPLOY_RULE.ceilingChanges || waitedMs >= DEPLOY_RULE.ceilingHours * 3_600_000) {
    const since = clockUtc(facts.oldestMergedAt);
    const n = facts.changeCount;
    const waited = `${n} change${n === 1 ? " has" : "s have"} waited${since ? ` since ${since}` : ""}`;
    const busy = lineCount <= DEPLOY_RULE.quietLine ? "" : " and the merge line has not been quiet";
    const base = `${waited}${busy}. ${lineCount} in the line wait ${holdWords(facts.deployHoldMinutes)}.`;
    return deploy(6, `${base}${runner ? ` ${runner}` : ""}`);
  }
  const hysteresis = !!facts.wasDeploying && lineCount > DEPLOY_RULE.quietLine && lineCount < DEPLOY_RULE.flipLeaveLine;
  if (lineCount <= DEPLOY_RULE.quietLine || hysteresis) {
    const base = hysteresis
      ? `The merge line is still quiet enough (${lineCount} in it), so this is still the moment.`
      : `The merge line is quiet (${lineCount} in it), so this is the cheapest moment.`;
    if (runner) return deploy(7, `${base} ${runner}`);
    const n = facts.changeCount;
    return deploy(7, `${base} ${n} change${n === 1 ? " goes" : "s go"} live.`);
  }
  const base = `Nothing in it is urgent (${changeSummary(facts)}) and ${lineCount} are in the merge line; deploying now holds them ${holdWords(facts.deployHoldMinutes)}.`;
  return leave(8, base);
}
