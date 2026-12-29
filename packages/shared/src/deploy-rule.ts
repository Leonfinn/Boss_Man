// BOS-3850 (ticket B of six from BOS-3847): the deploy rule. One pure function takes the saved facts and returns
// the recommended button, its Why line, and (when it says Leave it for now) when Boss Man asks again. The card
// (server deploy and by-hand update), Settings -> Updates and the tests all read this one place, so the words and
// the rule can never disagree. The four starting numbers (3 and 6 in the merge queue, 8 hours, 15 changes) live
// here as named constants.
import { cleanRecommendedWhy, RECOMMENDED_WHY_MAX } from "./recommended-why.js";

export const DEPLOY_RULE = {
  /** At or below this many merges in the merge queue, the queue is quiet and a deploy is worth offering (row 7). */
  quietLine: 3,
  /** A card that already says deploy only flips back to Leave it for now at this many in the merge queue (no flip-flopping). */
  flipLeaveLine: 6,
  /** The longest a change may wait before the ceiling makes deploying worth it (row 6). */
  ceilingHours: 8,
  /** The number of changes waiting that makes deploying worth it (row 6). */
  ceilingChanges: 15,
  /** The trial every one-click server update runs after it switches. A by-hand update has none. */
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
  /** Row 1: the last server update failed and its cause is not known, or this version must not be retried. */
  failedUpdate?: { causeUnknown?: boolean; doNotRetry?: boolean; failedAt?: string | null } | null;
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
  /** Every counted change is one small low-risk change (for "(1 small change)" / "(3 small changes)"). */
  smallChange?: boolean;
  /** How many of the changes changed runner code. */
  runnerChanges?: number;
  /** When the oldest change in the range merged (ISO). */
  oldestMergedAt?: string | null;
  /** "N in the merge queue": the same figure as the menu badge; null when the queue can't be read. */
  mergeLineCount: number | null;
  /** BOS-3720's runner rule: needed, not needed, or can't tell. */
  runnerNeed: DeployRunnerNeedState;
  /** The tickets that changed runner code, when known (BOS-3720's answer). */
  runnerNeedRefs?: string[];
  /** How long a deploy holds the queue, in minutes; null when fewer than three updates are on record ("at least 15 minutes"). */
  deployHoldMinutes?: number | null;
  /** True when the open card already recommends a deploy, so the 6-in-queue flip rule applies. */
  wasDeploying?: boolean;
};

export type DeployRuleRow = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;

export type DeployRuleResult = {
  action: "deploy" | "leave";
  /** The button text to recommend, for the card's own variant. */
  button: string;
  /** The one-line reason (at most RECOMMENDED_WHY_MAX characters). */
  why: string;
  /** The second line under a Leave it for now recommendation: when Boss Man asks again. */
  asksAgain?: string;
  /** Which row of section 3 of the design page decided it. */
  row: DeployRuleRow;
};

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;
const pad2 = (n: number) => String(n).padStart(2, "0");

/** A time the owner reads: "6 Dec, 07:10 UTC". Always UTC, always with the day. */
const clockStamp = (ms: number): string => {
  const d = new Date(ms);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}, ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())} UTC`;
};

const isoStamp = (iso: string | null | undefined): string | null => {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? clockStamp(ms) : null;
};

const holdWords = (minutes: number | null | undefined): string => {
  if (minutes == null || !Number.isFinite(minutes)) return `at least ${DEPLOY_RULE.trialMinutes} minutes`;
  const m = Math.max(DEPLOY_RULE.trialMinutes, minutes);
  const rounded = Math.max(DEPLOY_RULE.trialMinutes, Math.round(m / 5) * 5);
  return `about ${rounded} minutes`;
};

const queueSentence = (facts: DeployRuleFacts, count: number | null): string => {
  if (facts.variant === "by-hand" || count == null || count <= 0) return "";
  return `${count} ticket${count === 1 ? "" : "s"} in the merge queue would wait ${holdWords(facts.deployHoldMinutes)}.`;
};

const runnerSentence = (facts: DeployRuleFacts): string => {
  if (facts.runnerNeed === "needed") {
    const ref = facts.runnerNeedRefs?.find((r) => !!r);
    return `The runners need updating too${ref ? ` (${ref})` : ""}.`;
  }
  if (facts.runnerNeed === "unknown") return "Boss Man can't tell whether the runners need updating.";
  return "";
};

/** Add the runner sentence last, only when the whole line still fits the Why limit; otherwise the button says it. */
const withRunner = (base: string, facts: DeployRuleFacts): string => {
  const runner = runnerSentence(facts);
  if (!runner) return base;
  const line = `${base} ${runner}`;
  return line.length <= RECOMMENDED_WHY_MAX ? line : base;
};

/** Shorten a quoted problem at a whole word, ending it with "…". */
const shortenAtWord = (text: string, max: number): string => {
  if (text.length <= max) return text;
  const budget = max - 1;
  if (budget <= 0) return "…";
  let out = "";
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const next = out ? `${out} ${word}` : word;
    if (next.length > budget) break;
    out = next;
  }
  if (!out) out = text.slice(0, Math.max(1, budget)).trimEnd();
  return `${out}…`;
};

const changeSummary = (facts: DeployRuleFacts): string => {
  const n = facts.changeCount;
  if (n <= 0) return "";
  if (facts.smallChange) return ` (${n} small change${n === 1 ? "" : "s"})`;
  return ` (${n} change${n === 1 ? "" : "s"})`;
};

const asksAgainFor = (row: DeployRuleRow, facts: DeployRuleFacts): string => {
  if (row === 1) {
    return facts.failedUpdate?.causeUnknown ? "Boss Man won't ask again until the cause is known." : "Boss Man won't offer this version again by itself.";
  }
  const base = `Boss Man will ask you when ${DEPLOY_RULE.quietLine} or fewer tickets are in the merge queue, as soon as an urgent fix is merged`;
  const oldestMs = facts.oldestMergedAt ? Date.parse(facts.oldestMergedAt) : NaN;
  if (Number.isFinite(oldestMs)) return `${base}, or by ${clockStamp(oldestMs + DEPLOY_RULE.ceilingHours * 3_600_000)} at the latest.`;
  return `${base}.`;
};

/**
 * The deploy rule: the first row of section 3 of the design page that fits wins, with Soo's wording for BOS-3850.
 * 1. Last update failed, cause unknown, or this version must not be retried -> Leave it for now.
 * 2. Live-problem fix in the range -> Deploy.
 * 3. High/critical security fix in the range -> Deploy.
 * 4. Merge-check fix that needs deploying in the range -> Deploy.
 * 5. Priority 1 work merged -> Deploy.
 * 6. Ceiling (15 changes or oldest waited 8 hours) -> Deploy.
 * 7. Nothing urgent, 3 or fewer in the merge queue (or already deploying and still under 6) -> Deploy.
 * 8. Nothing urgent, busy queue, or queue unreadable -> Leave it for now.
 */
export function recommendDeploy(facts: DeployRuleFacts): DeployRuleResult {
  const variant = facts.variant ?? "deploy";
  const runnerNeeded = facts.runnerNeed === "needed" || facts.runnerNeed === "unknown";
  const deployButton = variant === "by-hand" ? (runnerNeeded ? APPROVE_HAND_APPLY_AND_RUNNERS : APPROVE_HAND_APPLY) : runnerNeeded ? DEPLOY_AND_RUNNERS : DEPLOY;
  const leave = (row: DeployRuleRow, why: string): DeployRuleResult => ({
    action: "leave",
    button: LEAVE_FOR_NOW,
    why: cleanRecommendedWhy(why) ?? why,
    asksAgain: asksAgainFor(row, facts),
    row,
  });
  const deploy = (row: DeployRuleRow, why: string): DeployRuleResult => ({
    action: "deploy",
    button: deployButton,
    why: cleanRecommendedWhy(why) ?? why,
    row,
  });
  const lineCount = facts.mergeLineCount;
  const queue = queueSentence(facts, lineCount);

  const failed = facts.failedUpdate;
  if (failed?.causeUnknown) return leave(1, "The last update failed and nobody has confirmed the cause yet.");
  if (failed?.doNotRetry) return leave(1, "This version failed and should not be tried again.");

  const live = facts.liveFixes?.filter((f) => !!f.symptom.trim()) ?? [];
  if (live.length) {
    const first = live[0]!;
    const symptom = first.symptom.trim();
    const ref = first.ref ? ` (${first.ref})` : "";
    const prefix = `It fixes a live problem: "`;
    const suffix = `"${ref}.${queue ? ` ${queue}` : ""}`;
    let base = `${prefix}${symptom}${suffix}`;
    const withRun = withRunner(base, facts);
    if (withRun !== base) return deploy(2, withRun);
    if (base.length > RECOMMENDED_WHY_MAX) {
      const maxSymptom = RECOMMENDED_WHY_MAX - prefix.length - suffix.length;
      base = `${prefix}${shortenAtWord(symptom, maxSymptom)}${suffix}`;
    }
    return deploy(2, base);
  }
  if (facts.securityFix) {
    const ref = facts.securityFix.ref ? ` (${facts.securityFix.ref})` : "";
    const base = `It has a security fix rated ${facts.securityFix.risk}${ref}.${queue ? ` ${queue}` : ""}`;
    return deploy(3, withRunner(base, facts));
  }
  if (facts.mergeCheckFix) {
    const ref = facts.mergeCheckFix.ref ? ` (${facts.mergeCheckFix.ref})` : "";
    const held = facts.mergeCheckFix.heldTickets ?? 0;
    const heldPart = held > 0 ? ` ${held} ticket${held === 1 ? "" : "s"} ${held === 1 ? "is" : "are"} held until it is live.` : "";
    const base = `It fixes the check that runs before work is merged${ref}.${heldPart}`;
    return deploy(4, withRunner(base, facts));
  }
  const priority = (facts.priority1 ?? []).map((p) => p.ref).filter((r): r is string => !!r);
  if (priority.length) {
    const list =
      priority.length === 1
        ? priority[0]!
        : priority.length === 2
          ? `${priority[0]} and ${priority[1]}`
          : `${priority[0]}, ${priority[1]} and ${priority.length - 2} more`;
    const base = `It has ${list}, which you marked Priority 1.`;
    return deploy(5, withRunner(base, facts));
  }
  const nowMs = Date.parse(facts.now);
  const oldestMs = facts.oldestMergedAt ? Date.parse(facts.oldestMergedAt) : NaN;
  const waitedMs = Number.isFinite(nowMs) && Number.isFinite(oldestMs) ? Math.max(0, nowMs - oldestMs) : 0;
  if (facts.changeCount >= DEPLOY_RULE.ceilingChanges || waitedMs >= DEPLOY_RULE.ceilingHours * 3_600_000) {
    const stamp = isoStamp(facts.oldestMergedAt);
    const n = facts.changeCount;
    const lead = stamp
      ? n === 1
        ? `1 change has waited since ${stamp}, so it's time to update.`
        : `${n} changes are waiting, the oldest since ${stamp}, so it's time to update.`
      : n === 1
        ? "1 change is waiting, so it's time to update."
        : `${n} changes are waiting, so it's time to update.`;
    return deploy(6, withRunner(`${lead}${queue ? ` ${queue}` : ""}`, facts));
  }
  const hysteresis = !!facts.wasDeploying && lineCount != null && lineCount > DEPLOY_RULE.quietLine && lineCount < DEPLOY_RULE.flipLeaveLine;
  if (lineCount != null && (lineCount <= DEPLOY_RULE.quietLine || hysteresis)) {
    let base: string;
    if (hysteresis) base = `${lineCount} tickets are in the merge queue, few enough to update now.`;
    else if (lineCount <= 0) base = "The merge queue is empty, so this is a good time to update.";
    else if (lineCount === 1) base = "Only 1 ticket is in the merge queue, so this is a good time to update.";
    else base = `Only ${lineCount} tickets are in the merge queue, so this is a good time to update.`;
    return deploy(7, withRunner(base, facts));
  }
  if (lineCount == null) return leave(8, "Nothing in it is urgent, and Boss Man can't read the merge queue just now.");
  const lead = `Nothing in it is urgent${changeSummary(facts)} and ${lineCount} ticket${lineCount === 1 ? "" : "s"} ${lineCount === 1 ? "is" : "are"} in the merge queue.`;
  const second = variant === "by-hand" ? "The update restarts Boss Man, which can set them back." : `Updating now would hold them up for ${holdWords(facts.deployHoldMinutes)}.`;
  return leave(8, `${lead} ${second}`);
}
