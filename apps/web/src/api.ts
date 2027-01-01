// The browser talks to the server's JSON API on the same origin, with the session cookie.
import { reportAnswered, reportFailure, reportSlow } from "./server-watch";
import { sharedGet } from "./shared-get";
import type { CompanyStanding, Criterion, DeviceMeasures, DeviceProfile, DeviceReport, FeatureProgress, PortalShowVerdict, RecurSchedule, ShareStep, StartHold, UncommittedFiles, WorkInHandSummary } from "@boss-man/shared";

export type { StartHold, WorkInHandSummary };

export type { Criterion, DeviceMeasures, DeviceProfile, DeviceReport, FeatureProgress };

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** Which field a save conflict is about (BOS-905): title, body or acceptanceCriteria. */
    readonly field?: string,
    /** True when the server sent its own sentence (a `message`), not only a code. */
    readonly sentByServer = false,
    /** The server's short code, when it sent one. */
    readonly code?: string,
  ) {
    super(message);
  }
}

/** The server's short error codes, as sentences the owner can read. */
const PLAIN_ERROR_CODES: Record<string, string> = {
  not_found: "That item no longer exists. Reload the page.",
  already_exists: "Something with that name already exists.",
  unknown_reference: "Something this refers to has been removed. Reload and try again.",
  constraint_violated: "That change clashes with existing data, so it wasn't saved.",
  internal_error: "Something went wrong on the server. Try again; if it keeps happening, tell the CEO.",
  already_set_up: "This Boss Man already has an owner account. Sign in instead.",
};

/** What a failed request means in plain words, for when the server sent no message of its own. */
export function plainStatus(status: number, error?: unknown): string {
  if (status === 502 || status === 503 || status === 504) return "Boss Man is restarting or switching versions for a moment, so your click may not have gone through. Wait a few seconds and look at the page: if the card is still there, press the button again.";
  if (status === 404 && error === "not_open") return "This card was already closed, so there is nothing more to do here.";
  if (status === 401) return "You have been signed out. Sign in again, then repeat that.";
  const plain = typeof error === "string" && Object.hasOwn(PLAIN_ERROR_CODES, error) ? PLAIN_ERROR_CODES[error] : undefined;
  if (plain) return plain;
  // A code we have no words for: say so in a sentence and keep the code only as a reference at the end.
  if (typeof error === "string" && /^[a-z][a-z0-9_]*$/.test(error)) {
    return `Something went wrong (code ${status}). Nothing needs doing from you; try again, and tell the CEO if it keeps happening. Reference: ${error}.`;
  }
  return typeof error === "string" && error ? error : `Something went wrong (code ${status}). Nothing needs doing from you; try again, and tell the CEO if it keeps happening.`;
}

function readOnly(init: { method?: string; body?: unknown }) {
  return (init.method ?? "GET") === "GET" && init.body === undefined;
}

export async function api<T>(path: string, init: { method?: string; body?: unknown; signal?: AbortSignal } = {}): Promise<T> {
  // Two hooks polling the same read share one request and its result (BOS-408).
  if (readOnly(init)) return sharedGet(path, (signal) => apiOnce<T>(path, { ...init, signal }));
  return apiOnce<T>(path, init);
}

/** One request, no sharing: what `api` sends for a write, or a path nothing else should join. */
export async function apiOnce<T>(path: string, init: { method?: string; body?: unknown; signal?: AbortSignal } = {}): Promise<T> {
  // A read that never answers must fail like an error, so a poll waiting on it retries on its next tick
  // instead of sitting on "Checking…" until the tab is reloaded (BOS-2559). Reads only: a write may be slow.
  if (!readOnly(init)) return sendOnce<T>(path, init);
  const guard = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    guard.abort();
  }, READ_TIMEOUT_MS);
  const forward = () => guard.abort();
  if (init.signal?.aborted) guard.abort();
  else init.signal?.addEventListener("abort", forward, { once: true });
  try {
    return await sendOnce<T>(path, { ...init, signal: guard.signal });
  } catch (err) {
    if (timedOut && (err as Error).name === "AbortError") {
      const slow = new ApiError(0, "Boss Man took too long to answer. It will try again shortly.");
      reportFailure(slow);
      throw slow;
    }
    throw err;
  } finally {
    clearTimeout(timer);
    init.signal?.removeEventListener("abort", forward);
  }
}

/** How long a read may wait for its answer (the whole body included). Under the shared-read hold of 60 s (shared-get.ts). */
export const READ_TIMEOUT_MS = 30_000;

async function sendOnce<T>(path: string, init: { method?: string; body?: unknown; signal?: AbortSignal }): Promise<T> {
  let res: Response;
  // How long the server took, so a stall that still answers shows the banner (BOS-637).
  const started = Date.now();
  try {
    res = await fetch(path, {
      method: init.method ?? "GET",
      credentials: "same-origin",
      headers: init.body !== undefined ? { "content-type": "application/json" } : {},
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: init.signal,
    });
  } catch (err) {
    if ((err as Error).name === "AbortError") throw err;
    const went = new ApiError(0, "Can't reach the Boss Man server.");
    reportFailure(went);
    throw went;
  }
  reportAnswered();
  // A write may legitimately take a long time (a company delete purges folders): the stall banner is for reads.
  if (readOnly(init)) reportSlow(Date.now() - started);
  const text = await res.text();
  let data: Record<string, unknown> = {};
  try {
    data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    // A proxy's own error page, not JSON: fall through to the plain message for the status.
  }
  if (!res.ok) {
    // A rejected secret lists what's wrong with it; other errors carry a message.
    const problems = Array.isArray(data.problems) ? (data.problems as string[]).join(" ") : null;
    const failed = new ApiError(res.status, problems ?? String(data.message ?? plainStatus(res.status, data.error)), typeof data.field === "string" ? data.field : undefined, problems !== null || typeof data.message === "string", typeof data.error === "string" ? data.error : undefined);
    reportFailure(failed);
    throw failed;
  }
  return data as T;
}

// ---------- Shapes the screens use ----------

export type Agent = { id: string; companyId: string; name: string; role: "ceo" | "manager" | "worker"; agentKind: string; model: string | null; fundingSourceId: string | null; paused: boolean; starred: boolean; duty: string | null; title?: string | null; template?: string | null; avatarAt?: string | null };
export type Company = { id: string; name: string; mission: string | null; paused: boolean; purpose?: "code" | "documents" | "homelab" | "media" | null; purposeToggles?: Record<string, boolean | string[]> | null; mergeTrainOn?: boolean | null; goalCheckDays?: number; nudgesPerHour?: number; adviceTimeoutMinutes?: number; maxRunMinutes?: number | null; standingRules?: string | null; standingRulesBy?: string | null; standingRulesAt?: string | null; permissionJudge?: "off" | "watch" | "advise" | "act"; autoTempCleanup?: boolean; fenceMode?: "off" | "watch" | "enforce"; fenceModeChosenAt?: string | null; diskCapBytes?: number | null; holdStartsMergesWaiting?: number | null; holdStartsQuickChecksQueued?: number | null; holdStartsOwnerWaiting?: number | null; ticketPrefix?: string | null; nextTicketNumber?: number; agents: Agent[]; projects?: { id: string; name: string; starred: boolean }[] };
export type Project = {
  id: string;
  companyId: string;
  name: string;
  archivedAt?: string | null;
  repoUrl: string | null;
  defaultBranch: string;
  verifyCommand: string | null;
  deepVerifyCommand: string | null;
  /** How approved work lands (R59), and the git host found for the repo. */
  landing: "merge" | "pull_request";
  gitHost: "github" | "gitea" | null;
  gitApiBase: string | null;
  /** BOS-4243: whether Boss Man sends this project's work to GitHub for CI: "every_merge", "review_only", "before_release" or "off". */
  githubCi?: "every_merge" | "review_only" | "before_release" | "off";
  starred: boolean;
  ticketCostCapMicros: number | null;
  monthlyCapMicros: number | null;
  /** BOS-4241: hourly cap on GitHub writes per token (null = default 40). */
  githubWritesPerHour?: number | null;
};

/** Review routing per risk tier (step 1): "ceo", "senior-dev" or an agent id; the plan column also takes "owner" and "none". */
/** A reviewer cell: "ceo", "senior-dev", one agent id, or several agent ids (each review goes to one of them). */
export type ReviewerRef = string | string[];
export type ReviewRule = { planApprover: string; reviewer: ReviewerRef; ownerSignoff: boolean; /** Extra reviews: a kind that is missing is off; "marked" is a legacy value the migration replaced. */ kinds?: Partial<Record<ReviewKindName, ReviewerRef>> };
export type ReviewKindName = "security" | "infra" | "adversarial";
export const REVIEW_KINDS: ReviewKindName[] = ["security", "infra", "adversarial"];
export type ReviewPolicy = Record<Risk, ReviewRule>;
export type Risk = "trivial" | "low" | "medium" | "high" | "critical";
export const RISKS: Risk[] = ["trivial", "low", "medium", "high", "critical"];

/** A permission request in plain words, worked out by the server (shared/explain.ts). */
export type PushReading = {
  kind: "ticket" | "branch" | "many" | "unnamed" | "unreadable";
  headline: string;
  ticketId?: string;
  ref?: string;
  warnings: string[];
  dangerous: boolean;
};
export type PermissionExplanation = { title: string; summary: string; effect: "reads" | "changes" | "deletes" | "network" | "pushes" | "unknown"; command?: string; reason?: string; alwaysNote?: string; ownerWhy?: string; scratch?: { note: string; unchecked: string[] }; push?: PushReading };

/** One of Boss Man's alerts the Scrum Master or the CEO still holds (BOS-64): not the owner's yet. */
/** Where a decision stands with the CEO after the owner pressed "Ask the CEO for advice". */
export type Advice = { state: "asking" | "reissued" | "clarified" | "handled" | "timed_out" | "replacement" | "advised"; note?: string; askedAt?: string; at?: string; replacedBy?: string; replaces?: string; summary?: string; originalQuestion?: string; what?: string; needed?: string; recommendation?: "allow" | "deny"; denyStops?: string; why?: string };
/** A decision the CEO settled: by advice (advice), a permission request it answered itself (settled, BOS-111), or a stale/duplicate card it cleared (withdrawn, BOS-149). */
export type AdvisedDecision = {
  id: string;
  companyId: string;
  question: string;
  about?: Array<{ ticketId: string; ref: string | null; title: string }>;
  advice?: Advice;
  settled?: { by: string; answer: string; note: string | null; command: string | null; tempCleanup: boolean; workingCopy?: boolean };
  withdrawn?: { by: string; note: string; /** The closed-card notice a card Boss Man closed by itself left (BOS-740). */ notice?: string; /** A plan card a newer plan replaced (BOS-1219): the newer card, its author (null if unknown) and when. */ newer?: { id: string; author: string | null; at: string } };
};
/** BOS-3075: `question` is the card's first line, written to the team; `ownerLine`, when the alert has one, is written to the owner. */
export type TeamAlert = { id: string; companyId: string; question: string; ownerLine?: string | null; holder: string; /** BOS-3447: actsNext's plan line while the holder's plan stands ("The CEO plans to act by 14:30 UTC."); absent from an older server. */ plan?: string | null; since: string; /** BOS-5038: see Decision.staleReason. */ staleReason?: string | null };
/** A card Boss Man closed by itself in the last couple of hours (BOS-739): the notice, and the steps it showed. */
export type ClosedNotice = {
  /** "closed": Boss Man closed it by its own check (its ticket finished, a plan approved elsewhere; BOS-1691). */
  why: "live" | "newer" | "switched-back" | "replaced" | "withdrawn" | "closed";
  text: string;
  at: string;
  until: string;
  commit?: string;
  newer?: { decisionId: string; label: string };
};
export type ClosedNoticeCard = {
  id: string;
  companyId: string;
  question: string;
  /** A hand-apply card keeps its steps as `handSteps`; a hand-apply to-do as `steps` (BOS-739). */
  context: { type?: string; steps?: string[]; handSteps?: string[]; check?: string; rollback?: string };
  notice: ClosedNotice;
};

/** An agent's harness/provider/model/paid-from setup on a model-change card (BOS-128). */
export type ModelConfigView = { harness: string; provider: string; model: string; fundingSourceId: string; fundingSourceName?: string };

/** What a Boss Man update contains, as the deploy card shows it (BOS-213). */
export type DeployUpdate = {
  from: string;
  to: string;
  total: number;
  files: number;
  changes: Array<{ ticketId: string; ref: string; title: string }>;
  more: number;
  otherCommits: string[];
  otherMore?: number;
  handBecause?: string;
  handFiles?: string[];
  handEffect?: "server" | "deployer" | "both";
  needsDeployerCopy?: boolean;
  needsRunnerUpdate?: boolean;
  risks: string[];
};

export type Decision = {
  id: string;
  companyId: string;
  kind: string;
  question: string;
  options: string[];
  recommendedOption: string | null;
  /** BOS-3849: the one-line reason for the recommended answer (at most 160 characters); shown as "Why: …" under its button. */
  recommendedWhy?: string | null;
  tier: "ceo" | "owner";
  createdAt: string;
  companyName: string;
  agentName: string | null;
  /** The agent a CEO-tier decision is put to instead of the CEO (review policy). */
  forAgentName?: string | null;
  blocks: Array<{ ticketId: string; ref?: string | null; title: string }>;
  /** The tickets this decision is about (the ones it holds up directly). */
  about?: Array<{ ticketId: string; ref: string | null; title: string }>;
  /** BOS-1744: the projects of the tickets this card is about; empty = company-wide. */
  projects?: Array<{ id: string; name: string }>;
  /** Ticket references written in the card's text, resolved in the owner's own company. */
  refs?: Record<string, { ticketId: string; ref: string; title: string }>;
  score: number;
  parts: { blocking: number; urgency: number; age: number; liveRun: number };
  reasons: string[];
  /** The rank reason that is only the card's age; the card shows the age itself and hides this one (BOS-869). */
  ageReason: string;
  dueDate: string | null;
  /** BOS-5038: what has changed about the card's tickets since it was written, in plain words; null when nothing has, absent from an older server. */
  staleReason?: string | null;
  /** (BOS-551) For a card that needs your hands: its place in the do-this-next order, 1-based. */
  step?: number | null;
  /** (BOS-551) Shown in the "Waiting, nothing to do yet" group: why there is nothing to do on this card now. */
  waiting?: string | null;
  /** (BOS-551) A short label for the card this one must be done after, for each one. */
  doAfter?: string[];
  /** (BOS-551) A short label for the card this one must be done before, for each one. */
  doBefore?: string[];
  context?: { type?: string; /** An owner to-do's target (BOS-3074), such as "server". */ target?: string; /** BOS-3850: the facts the deploy rule used (saved on a server update card). */ ruleFacts?: import("@boss-man/shared").DeployRuleFacts; /** BOS-1755: the card's ticket finished while it was still unanswered; it stays open for the owner. */ keptOpen?: { note: string; at: string }; /** BOS-2742: options the raiser marked as needing a screenshot, on top of the ones whose words promise one. */ attachOptions?: string[]; /** BOS-2798: options the raiser marked as needing text in the note. */ noteOptions?: string[]; /** BOS-2085: a go-live card's live line on the high or critical repo security alerts open now. */ openAlerts?: string;/** A stale blocker: the ticket in the way (absent when it is an engagement). */ blockerTicketId?: string | null; advice?: Advice; handoverRanOut?: { at: string }; /** A skill the CEO proposed. */ proposalId?: string; /** Numbered steps when the owner must do something. */ steps?: string[]; /** Where each step's clicks came from (R19), by step (BOS-1665). */ stepSources?: Array<import("@boss-man/shared").StepSource | null>; /** BOS-1660: why and how long from the agent, where written by Boss Man from the steps. */ opening?: { why: string; minutes: number; where: string[] }; /** What the owner-step lint flagged (BOS-417), and a CEO override with its reason. */ lint?: { warn: Array<{ step: number; problem: string }>; override?: { reason: string; findings: Array<{ step: number; rule?: string; problem: string }>; /** One per reason, with the findings it covers (R35). */ entries?: Array<{ reason: string; findings: Array<{ step: number; rule?: string; problem: string }> }> }; /** How the host commands were proven (R11, DR-024): shown as a banner. */ proof?: { rehearsed: true; script: string; commit: string } | { rehearsed: false; part: string } }; /** An owner to-do (BOS-122): how to check the approved change worked. */ check?: string; /** An owner to-do: how to roll it back. */ rollback?: string; /** An owner to-do: the note from the last "A step failed". */ lastFailure?: { note: string; at: string }; /** What the agent tried first, and why it needs the owner. */ triedFirst?: string; /** An instruction change: the full new text (the question holds only its start). */ instructions?: string; /** A standing-rules change: the exact text that will be saved (already stripped and capped). */ text?: string; hires?: Array<{ name: string; template?: string; title?: string | null; model?: string | null; harness?: string; provider?: string; fundingSourceId?: string | null; fundingSourceName?: string; /** BOS-2824: the funding source's kind, for the plan's cost line and each hire's folded details. */ fundingSourceKind?: string; skills?: string[]; reason: string }>; /** BOS-2824: the team plan's one-line cost, in plain words, and who already covers what. */ costLine?: string; covered?: string; /** A hire: the proposal the owner is being asked to approve. */ proposal?: { skills?: string[] }; /** A model-setup change: current and proposed values, and when it was applied. */ agentId?: string; before?: ModelConfigView; proposed?: ModelConfigView; applied?: { at: string; afterRunId: string | null; config?: ModelConfigView }; output?: string; planText?: string | null; /** BOS-3339: the planner's plain-words summary of a plan, shown first on the plan card. */ ownerSummary?: string; /** BOS-4428: the plan's Outcome line, and a warning when it only reports a problem. */ outcomeLine?: string; outcomeWarning?: string; /** BOS-3766: what work of the ticket's size has cost lately, shown as one line on a plan card; absent when there is too little history. */ planCostRange?: { lowMicros: number; highMicros: number }; ticketId?: string | null; projectId?: string; reviewId?: string; reviewerAgentId?: string; /** A review stall's review kind ("code", "security", ...). */ kind?: string; /** A Boss Man update card or to-do: what it contains, in plain words. */ update?: DeployUpdate; /** A Boss Man update carrying the fix for a live problem (BOS-639): its heading leads the card. */ urgent?: { heading: string; fixes: Array<{ ticketId: string; ref: string; symptom: string }>; repeat?: boolean }; /** A hand-apply card: the steps the owner will need to do, shown before approval. */ handSteps?: string[]; /** A self-update that needs applying by hand (infra change). */ infra?: boolean; explain?: PermissionExplanation; /** The rules judge's reading (BOS-337); `reason` is a fixed label. */ judge?: { mode: "watch" | "advise"; verdict: "allow" | "deny"; reason: string; /** The model second opinion (BOS-338); `reason` is the model's cleaned line, or why it failed. */ second?: { state: "pending" | "allow" | "deny" | "failed"; reason?: string } }; always?: Array<{ label: string; what?: string }>; /** The agent an "always" rule is limited to unless the owner widens it (BOS-294). */ alwaysAgent?: { id: string; name: string }; rule?: { name: string; outcome: string; match: { kinds?: string[]; commandPattern?: string; titlePattern?: string; safeOnly?: boolean } }; /** A hand-applied server update's to-do (BOS-420): how quiet the machine is. */ quiet?: { ready: boolean; runs: number; checks: number; /** BOS-3116: merges waiting on GitHub CI now (shown beside the running checks; they never hold the update). */ ciWaiting?: number; freeMb: number | null; needMb: number | null; why: string[]; at: string }; /** A sign-off card (BOS-1236): who reviewed and what they said, the last quick check, the risk, the size of the change and who built it. */ reviews?: Array<{ name: string; kind: string; verdict: "passed" | "changes" | "waiting" | "overruled" }>; quickCheck?: { result: "passed" | "failed"; sha: string; at: string } | null; files?: number | null; builder?: string | null; risk?: string };
  /** For a stalled run: what the owner needs to judge it, worked out by the server when asked. */
  evidence?: StallEvidence | null;
};

/** (BOS-969) The Decisions menu badge and page heading: how many cards need the owner now, and how
 * many are folded into "Waiting, nothing to do yet". One server figure, so the two never drift. */
export type DecisionTally = { open: number; waiting: number; oldestOpenAt?: string | null; medianAnswerMs?: number | null };

export type StallEvidence = {
  runId: string;
  agent: string | null;
  ticketId: string | null;
  ticket: string | null;
  startedAt: string;
  lastEventAt: string | null;
  lastStep: TranscriptItem | null;
  runner: { connected: boolean; lastSeenAt: string | null };
  waitingOnOwner: boolean;
};

export type Ticket = {
  id: string;
  title: string;
  /** Its number in the company's sequence, shown as PREFIX-number. */
  number?: number | null;
  systemState: string;
  outcome: string | null;
  assigneeAgentId: string | null;
  assignedToOwner: boolean;
  dueDate: string | null;
  /** Why this in-progress ticket doesn't count towards the WIP limit; null when it counts (BOS-1172). */
  wipExempt?: "waits" | "plan" | "live" | "busy" | null;
  /** BOS-2879: this In progress ticket's own quick check is queued or running; it counts as "being checked", not "in progress". */
  ownCheck?: boolean;
  /** BOS-3531: on an In progress ticket with no run going, the server's own reason: held by a server/runner update, or waiting after a failed check. Null otherwise (the card's own fields, or "no reason recorded"). */
  idleReason?: "update_hold" | "failed_check" | null;
  /** BOS-1908: the ticket this In progress ticket's agent is running instead ("Agent busy on BOS-N"). */
  busyOnTicketId?: string | null;
  busyOnNumber?: number | null;
  /** BOS-1910: the watchdog's verdict, set once it has handed the ticket to the Scrum Master; never for Being checked, Merged watching or Next up. */
  looksStuck?: { rule: string; idleMs: number; since: string; /** BOS-2737: actionClaim's "who acts on it" line; absent from an older server. */ claim?: string } | null;
  /** BOS-5074: why a task given to an agent has not started yet (the shared answer), or null when that does not apply. */
  startHold?: StartHold | null;
  /** BOS-1908: in Ready, the agent's one "Next up": starts by itself when the agent finishes what it is running. */
  nextUp?: boolean;
  /** BOS-2911: in Ready, the tickets that fill the assignee's in-progress limit ("BOS-4"); null when it is not queued behind any. */
  queuedBehind?: string[] | null;
  blockedBy: Array<{ ticketId: string | null; until?: "merged" | "done" | null;ticketTitle?: string | null; ticketNumber?: number | null; /** BOS-3106: the blocker's state, for the Blocked lane's "wait on BOS-N (in review)". */ ticketState?: string | null; /** BOS-3636: the blocker's Board review sub-lane and whether it waits on the owner, so the label names the lane ("approved, waiting to merge"), not its stored state. */ ticketReviewStage?: "awaiting_review" | "merging" | "held" | "checking" | "held_before_review" | null; ticketWaitingOnOwner?: boolean | null; engagementId: string | null; decisionId: string | null }>;
  /** BOS-3106: when a blocked ticket may start again (ISO); sent only when set. */
  blockedUntil?: string | null;
  /** BOS-3106: the event a blocked ticket waits for (a WATCH_TRIGGERS name); sent only when set. */
  watchTrigger?: string | null;
  /** Agents running on the ticket right now, with what they're doing (e.g. "Security Reviewer reviewing"). */
  working?: string[];
  /** When the earliest of those runs began. */
  workingSince?: string | null;
  branch: string | null;
  risk: Risk | null;
  /** Relative size: 1, 2, 3, 5 or 8. */
  size?: number | null;
  planFirst: boolean;
  plan: string | null;
  planApprovedAt: string | null;
  /** The feature it delivers and the task it is a sub-task of, by title, on a board card. */
  featureId?: string | null;
  featureTitle?: string | null;
  /** The description; board cards carry it only when the search box asks (`?text=1`, BOS-2497). */
  body?: string | null;
  parentTitle?: string | null;
  lastActivityAt?: string;
  /** BOS-2400: when the ticket last changed state (the board sends the whole ticket row). */
  stateChangedAt?: string;
  /** In review with an owner sign-off decision still open (the "Your review" lane). */
  waitingOnOwner?: boolean;
  waitingDecisionId?: string | null;
  /** Owner-marked urgent: always passes the subscription quota hold. */
  urgent?: boolean;
  /** BOS-2485: a standing, repeated job; shown with a "Recurring" label. */
  recurring?: boolean;
  /** BOS-3263: a regular job's schedule, its next time (ISO) and whether it is paused; sent only for a ticket that has a schedule. */
  recurSchedule?: RecurSchedule | null;
  recurNextAt?: string | null;
  recurPaused?: boolean;
  /** BOS-1516: the urgent mark is the owner's "Priority 1" switch. */
  urgentByOwner?: boolean;
  /** A held wake's reset time and why, when routine work is paused by the quota hold. */
  quotaHeldUntil?: string | null;
  quotaHeldReason?: string | null;
  /** BOS-2200: "Waiting for Dylan's working hours, from 00:00" while its agent is outside its hours. */
  workingHoursNote?: string | null;
  /** The ticket can start now but its agent is held by the quota hold for other work (BOS-253). */
  quotaHeldAgent?: boolean;
  /** In review with no agent able to review it, so the owner approves it on the ticket. */
  noReviewer?: boolean;
  /** BOS-4017: its project has no code repo, so approving finishes the work rather than merging it. */
  noRepo?: boolean;
  /** Who an open agent review waits on and why, e.g. "Sam is busy on BOS-7". */
  reviewWait?: string | null;
  /** BOS-1546: a merged ticket that only waits to go live, in plain words, and the owner's open update card if there is one. */
  goLiveNote?: { text: string; cardId: string | null } | null;
  /** BOS-1907: what a merged ticket watches for after go-live, when the watch ends (the agent's date, else 14 days after go-live), and whether this split-out check ticket's parent is merged. */
  watchingFor?: string | null;
  watchUntil?: string | null;
  watchEndsAt?: string | null;
  /** BOS-4626: true when watchEndsAt fell back to the 14-day default (no recorded date and no criteria rule). */
  watchEndDefault?: boolean;
  /** BOS-4626: when the watch began (go-live or merge), so a past-end tag counts days from the real start. */
  watchStartedAt?: string | null;
  /** BOS-2934: merged, and it (or a check ticket's build) still waits for the update: counted as "waiting for go-live", not "watching". */
  goLiveWaiting?: boolean;
  /** BOS-2934: a check ticket whose build is itself still in the lane; the build's card counts the watch. */
  countedWithParent?: boolean;
  /** The merge commit, set once merged; with systemState "blocked" or "in_progress" it puts the card in the "Merged" lane (BOS-1636, BOS-1907, BOS-2965). */
  mergeCommit?: string | null;
  /** In review and not the owner's to act on: still with its reviewers, or approved by all of them and only merging (BOS-667). */
  reviewStage?: "awaiting_review" | "merging" | "held" | "checking" | "held_before_review" | null;
  /** BOS-3884: with reviewStage "held_before_review", what it waits on ("waits on BOS-12 (same files)"); its reviews open after that merges. */
  heldBeforeReview?: string | null;
  /** BOS-1906: with reviewStage "checking", where its quick check stands ("running now", "no. 3 in line"). */
  checkLine?: string | null;
  /** BOS-4423: the words for a ticket whose push for GitHub's CI before review waits for GitHub write budget. */
  githubBudgetWait?: string | null;
  /** BOS-4231: with reviewStage "checking", its quick check has passed and GitHub's CI before review is held: on a merge-check fix, or because the git host refused the push or was unreachable. BOS-4621 adds the host's own words for a refused push. */
  checkDeferred?: { why: "push" | "fix"; fixes: string[]; hostWords?: string } | null;
  /** BOS-2435: the git host's build result for a card in Review; null with no git host or no branch. */
  build?: { state: "passed" | "failed" | "running" | "none" | "unavailable"; failing: string[] } | null;
  /** A reviewer passed it but holds the merge (BOS-808). */
  hold?: ReviewHold | null;
  /** Where an approved ticket's merge is, in plain words ("Waiting for a check slot."). */
  mergeNote?: string | null;
  /** An open owner decision this ticket waits on, outside review sign-off. */
  ownerQuestion?: string | null;
  /** The open card behind `ownerQuestion`, so the Board's button opens that exact card. */
  ownerQuestionId?: string | null;
  approvedBy?: string | null;
};
/** A reviewer's "Passed, hold merge" (BOS-808): why, what it waits on, and the line the badge shows. */
export type ReviewHold = { id: string; /** Boss Man placed it (no reviewer re-checks it): it releases itself. */ system?: boolean; reason: string; reviewer: string | null; releaseAt: string | null; ready: boolean; /** BOS-2870: when Boss Man first asked the holder to release it. */ readySince?: string | null; label: string; waits: Array<{ kind: "ticket" | "decision"; id: string; label: string; closed: boolean }> };
export type TicketDetail = Ticket & { /** BOS-3077: when it went live and when it merged, for the "until" date of the wait line. */ liveAt?: string | null; mergedAt?: string | null;/** BOS-3076: set while its quick check is queued or running (Being checked); no reviewer is asked until it passes. */ checkHoldAt?: string | null;/** What the merged ticket's after-merge checks still wait for (BOS-1021; "later": BOS-3681). */ goLiveWait?: "server" | "runner" | "both" | "own" | "later" | null; hold?: ReviewHold | null; ref?: string | null; milestoneId: string | null; featureId: string | null; body: string | null; project: string; projectId: string; companyId: string; repoUrl: string | null; defaultBranch: string; assignee: string | null; mergeCommit: string | null; lastActivityAt: string; createdAt: string; landing: "merge" | "pull_request"; verifyCommand: string | null; ownerSignoff: boolean; pullRequestUrl: string | null; pullRequestNumber: number | null; pullRequestNote: string | null; watcherAgentId: string | null; watchEveryMinutes: number | null; watchedAt: string | null; monitorAt: string | null; monitorNote: string | null; monitorAttempts: number; monitorMax: number; acceptanceCriteria: Criterion[]; ownerSetup: string | null; /** The go-live card's opening lines (BOS-1650): what the setup changes, and what happens if it is skipped. */ ownerSetupWhy?: string | null; ownerSetupIfSkipped?: string | null; /** "Fixes live" (BOS-639): the live symptom this ticket fixes, set by the CEO, its author or a reviewer. */ fixesLive?: string | null; /** The CEO's plan and its deadline (BOS-1509). */ ceoPlan?: string | null; ceoPlanDeadline?: string | null; noCode: boolean; urgent: boolean; quotaHeldUntil?: string | null; quotaHeldReason?: string | null; /** The account the ticket's agent is paid from, by name (BOS-471). */ quotaHeldSource?: string | null; /** When another ticket really holds the agent, which one (BOS-471). */ quotaHeldOther?: { ref: string; title: string } | null; /** The owner's sign-off card for this ticket is open (BOS-471). */ signoffWaiting?: boolean; /** Where it stands on the owner's sign-off (BOS-503): waiting (card open), missing (owed, card being raised again), signed_off, or null when not needed. */ signoff?: "waiting" | "missing" | "signed_off" | null; /** BOS-3711: the same lane facts the Board and Dashboard use (absent from an older server). */ reviewStage?: "awaiting_review" | "merging" | "held" | "checking" | "held_before_review" | null; waitingOnOwner?: boolean; stateNote: string | null; /** When an agent last posted on it, a reply or a state note (BOS-314). */ lastPostAt?: string | null; blockedUntil: string | null; blockedUntilReason: string | null; /** Other open tickets of the project changing the same files (BOS-2179); advisory. */ branchOverlaps?: Array<{ ticketId: string; ref: string | null; title: string; state: string; files: string[]; more: number }> };
export type WorkspaceDiff = { baseCommit: string; head: string; commits: Array<{ sha: string; subject: string }>; files: Array<{ path: string; added: number; removed: number }>; diff: string; truncated: boolean; turn?: { number: number; at: string }; uncommitted?: UncommittedFiles };
/** A run going now that no card on the board shows (BOS-155). */
export type UnticketedRun = { id: string; agent: string | null; ticketId: string | null; ticket: string | null; purpose: string | null; origin: string | null; originFrom: string | null; originNote: string | null; wakeNote: string | null; runTicketId: string | null; startedAt: string };
/** `workingAgents` is the number of agents with a run going, the Dashboard's figure. */
/** A run going now on a ticket in another project of the company. */
export type OtherProjectRun = { id: string; agent: string | null; purpose: string | null; startedAt: string; ticketId: string; ticketNumber: number | null; ticketTitle: string; projectId: string; projectName: string };
/** BOS-2497: a board card leaves out the ticket's long text. The plan comes only as yes/no; the description only with `?text=1` (the search box asks for it). */
export type BoardTicket = Omit<Ticket, "plan"> & { hasPlan: boolean };
export type Board = { project: Project; workingAgents: number; workInHand?: WorkInHandSummary; withoutTicket: UnticketedRun[]; otherProjects?: OtherProjectRun[]; /** All done tickets in the project; the board sends only the newest unless asked for all. */ doneTotal?: number; columns: Array<{ id: string; name: string; systemState: string; wipLimit: number | null; tickets: BoardTicket[] }> };

export type FundingSource = {
  id: string;
  name: string;
  kind: string;
  provider: string;
  monthlyGrantMicros: number | null;
  cycleAnchor?: string | null;
  quotaHoldAt?: number;
  quotaOverage?: "pause" | "urgent" | "all";
  quotaDisabledWindows?: string[];
  secretId?: string | null;
  /** BOS-4861: the login env names this account really gives the company (its secret's grants, or the company's grants for a keyless account). */
  loginEnvs?: string[];
  fallbackRank?: number | null;
  /** A Google subscription only (BOS-3379): what Google's agy on the runner last said, and when. */
  signinState?: "signed_in" | "signed_out" | "unknown" | null;
  signinCheckedAt?: string | null;
  /** BOS-3485: "provider/key" of every model whose price Boss Man has read; on the list only. */
  pricedModels?: string[];
  /** Why the runner isn't starting Google's agy at all, whatever the sign-in state (BOS-4616). */
  signinStopReason?: string | null;
};
/**
 * A run's tokens, all four kinds (BOS-3425). `total` is the sum of the four; a card's token figure is this total,
 * with the breakdown shown under it, so the figure checks out against the plan's usage % and list price.
 */
export type TokenBreakdown = { total: number; input: number; output: number; cacheRead: number; cacheWrite: number };
/** The shares between companies on one subscription (DR-099, BOS-4675): the saved percentages and the lending switch. */
export type FundingSharesView = {
  lending: boolean;
  total: number;
  shares: Array<{ companyId: string; name: string; percent: number }>;
  /** Every other company: they use what the shares leave, between them. */
  noShare: Array<{ companyId: string; name: string }>;
};
export type FundingStatus = {
  source: FundingSource;
  /** BOS-3590: agents currently set to be paid from this account, listed by name with a link on its card. */
  assignedAgents?: Array<{ id: string; name: string; companyId: string; companyName: string }>;
  credit: { grantMicros: number; spentMicros: number; remainingMicros: number; fractionUsed: number; cycleStart: string; cycleEnd: string } | null;
  quota: Array<{ window: string; utilization: number; resetsAt: string | null; status: string | null; overageInUse: boolean; observedAt: string }>;
  /** Every window name the adapter has reported for this source, for the hold switches. */
  windowsSeen: string[];
  /** Whether new runs are going to this account right now (the owner's ranked Claude accounts, BOS-383). */
  claudeActive?: boolean;
  /** Per window: when it runs out at its pace so far (R78, BOS-1012); null with no readings. */
  forecasts: Record<string, { utilization: number; resetsAt: string | null; perHour: number | null; runsOutPerHour: number | null; runsOutAt: string | null; beforeReset: boolean; usedUpUntil?: string | null; weekRunsOutAt?: string | null } | null>;
  /** Synthetic's own used/limit reading, cached on the server; null for other providers, null counts mean unknown. */
  providerQuota?: {
    used: number | null;
    limit: number | null;
    renewsAt: string | null;
    /** "weekly" for the plan's weekly credits (the real measure, BOS-260); "requests" for the old request window. */
    measure?: "weekly" | "requests";
    /** Why no single key could be chosen (BOS-4715): nothing was asked, so the hold and the usage warnings are off. */
    noKey?: string;
    /** Seconds since the reading was taken from Synthetic (BOS-239); null when there is none. */
    ageSeconds: number | null;
    /** Recent readings, newest first. */
    history: Array<{ used: number; limit: number; renewsAt: string | null; takenAt: string }>;
    /** The warnings the owner has had this period (80, 100). */
    warned: number[];
  } | null;
  /** The provider's own read-only usage figure beside Boss Man's count (BOS-3337); null with no endpoint or key. */
  providerUsage?: {
    /** "key" is one API key's all-time usage, "account" the whole account's; never the same period as Boss Man's. */
    scope: "key" | "account";
    usedMicros: number;
    limitMicros: number | null;
    /** Seconds since the reading was taken from the provider. */
    ageSeconds: number;
  } | null;
  /**
   * BOS-3545: the daily readback. `against` is what the source is checked against (null when nothing: `none` says why, in
   * plain words starting "No outside figure to check against"); `last` is the newest day's result with both figures.
   */
  readback?: { against: string | null; none: string | null; last: { day: string; verdict: string; words: string } | null };
  /**
   * A provider that reports this cycle's balance (Ollama Cloud, BOS-4260): its own figure for the plan's spending
   * period and for Boss Man's 7-day window, read from the provider with the key the funding source holds. Null for
   * other providers, no readable key, or no reading yet, so the card falls back to Boss Man's own estimate.
   */
  providerAccount?: {
    /** What is left of the plan's included credits this period; null when unknown. */
    remainingMicros: number | null;
    /** The period's whole included allowance; null when unknown. */
    allowanceMicros: number | null;
    /** Spent of the included allowance this period (allowance − remaining); null when unknown. */
    spentMicros: number | null;
    periodStart: string | null;
    periodEnd: string | null;
    /** Remaining unexpired purchased (top-up) credits; null when not sent. */
    purchasedMicros: number | null;
    /** The account's own spend in the same 7 days as the card's chart; null when unknown. */
    windowSpentMicros: number | null;
    /** Requests the account recorded in that window; null when not sent. */
    windowRequests: number | null;
    /** Seconds since the figure was read from the provider. */
    ageSeconds: number;
  } | null;
  /** The last 7 days, oldest first, cut in `timeZone`; counts the runs this account served (BOS-3385). `tokens` is all four kinds (BOS-3425). */
  daily: Array<{ day: string; runs: number; tokens: TokenBreakdown; inputTokens: number; outputTokens: number; costMicros: number }>;
  /** For a Google subscription, the last 7 days' tokens and runs split by allowance model group (BOS-4098). */
  byGroup?: Array<{ group: string; label: string; runs: number; tokens: TokenBreakdown }>;
  /** BOS-3540: when this source's OpenCode runs started reading low (the earliest OpenCode run in the window) that were served by an OpenCode major below 2 and not counted from OpenCode's own store (1.x counts only the last model call; a run whose version is not known reads low too); null when every such run was counted from the store, served by 2.x (every call counted), or no run is OpenCode. Each run is judged by the histories in force when it started, not the runner's current version. The card says those runs read low and can't be corrected. */
  incompleteSince?: string | null;
  /** BOS-4508: the latest last-call-only OpenCode run in the window, so the old note can bound itself to its runs. */
  incompleteUntil?: string | null;
  /** BOS-4508: the earliest OpenCode 1.x run in the window counted completely from OpenCode's own store (BOS-4505); it holds every model call except the one small title call per session, so it reads low only by that. Null when none. */
  titleCallLowSince?: string | null;
  /** BOS-4508: the latest complete store-counted OpenCode run in the window, so the title-call note can bound itself to its runs. */
  titleCallLowUntil?: string | null;
  /** BOS-4618: the earliest OpenCode 1.x run in the window that read low by more than the one title call: the store read failed, a reopened session had no starting reading, or the run was cut off before its last turn was counted. Null when none. */
  fallbackLowSince?: string | null;
  /** BOS-4618: the latest such fallback run in the window, so its note can bound itself to its runs. */
  fallbackLowUntil?: string | null;
  /** The zone the days are cut in: the server's own. */
  timeZone?: string;
  /** Runs of the last 7 days with no record of the account that served them, whose agents are set to this source; kept out of the bars and totals. */
  notRecorded?: { runs: number; tokens: TokenBreakdown };
  /** The last 7 days per company, biggest first; `tokens` is all four kinds (BOS-3425). */
  byCompany?: Array<{ companyId: string; name: string; runs: number; tokens: TokenBreakdown; costMicros: number }>;
  /**
   * Each company's part of the plan's own weekly reading (BOS-4674), per weekly limit. Figures are tenths of a point: the
   * parts plus `outside` are `total`. "estimated": an old reading moved forward by the runs since. "reset": the week has
   * reset since the reading. `learning`: too few readings yet to tell outside use from Boss Man's own.
   */
  weeklyShares?: Array<{
    window: string;
    state: "read" | "estimated" | "reset";
    readAt: string;
    resetsAt: string | null;
    total: number;
    parts: Array<{ companyId: string | null; name: string; share: number }>;
    outside: number;
    learning: boolean;
    /** Hourly stretches of the week so far, for shareLending (BOS-4677). */
    steps?: ShareStep[];
    weekLeft?: number;
    /** When the current week ends (after a reset, the next reset). */
    weekEndsAt?: string;
    /** Where each company stands as the hold reads it: used, kept, why and held (BOS-4676/BOS-4677). */
    standing?: Record<string, CompanyStanding>;
  }>;
  /** The saved shares between companies and the lending switch (DR-099, BOS-4677); only on subscriptions. */
  shares?: FundingSharesView | null;
  /** Agents the shares don't hold because no account is chosen for them, by company (BOS-4727); null when that couldn't be read. */
  outside?: Array<{ companyId: string; name: string; canChoose: boolean; agents: Array<{ id: string; name: string }> }> | null;
  /** The last 7 days by agent and by project: plan tokens (all four kinds), pay-as-you-go spend and share of the source's total. */
  whoUsedIt?: {
    days: number;
    totalTokens: TokenBreakdown;
    totalMicros: number;
    agents: Array<{ id: string | null; name: string; tokens: TokenBreakdown; costMicros: number; share: number; engagement: boolean }>;
    agentsOthers?: { tokens: TokenBreakdown; costMicros: number; share: number; count: number } | null;
    projects: Array<{ id: string | null; name: string; company: string | null; tokens: TokenBreakdown; costMicros: number; share: number; engagement: boolean }>;
    projectsOthers?: { tokens: TokenBreakdown; costMicros: number; share: number; count: number } | null;
    /** Boss Man's own calls outside an agent run (BOS-3334), by what made them: wiki embeddings, the second opinion. */
    bossCalls?: Array<{ caller: string; label: string; tokens: TokenBreakdown; costMicros: number; share: number }>;
  };
  /** The last 8 weeks, newest first: plan use at each reset, spend and the times work was held for this source's quota. */
  weeks?: Array<{
    start: string;
    end: string;
    plans: Array<{ window: string; resets: number; peak: number; limit: number | null }>;
    spendMicros: number;
    holds: Array<{ window: string; startedAt: string; endedAt: string | null; ms: number }>;
  }>;
  totalSpentMicros: number;
  /**
   * Runs this source paid for in the last 7 days whose model Boss Man has no price for, so their cost is not counted
   * (BOS-3377, BOS-3208): the card says so instead of showing a bare $0.00. Empty when every run was priced.
   */
  unpricedRuns?: { runs: number; models: string[]; tokens: number; /** BOS-3485: those models whose published price is being looked up now. */ lookingUp?: string[] };
  /** BOS-3485: the prices Boss Man read for this provider, with where and when; absent when none were read. */
  prices?: ModelPricesView;
  coverage: string;
};
export type ModelPriceView = {
  provider: string;
  providerName: string;
  model: string;
  /** "applied" (in use), "held" (a new price waits for the CEO), "pending" (being looked up), "failed" (no price known). */
  status: "applied" | "held" | "pending" | "failed";
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  source: string | null;
  sourceKind: string | null;
  fetchedAt: string | null;
  lastCheckedAt: string | null;
  held: { input: number; output: number; source: string | null; at: string | null } | null;
  lastError: string | null;
  nextTryAt: string | null;
};
export type ModelPricesView = { prices: ModelPriceView[] };
export type BudgetRow = {
  policy: { id: string; scopeKind: string; scopeId: string; windowKind: string; limitMicros: number; onLimit: string };
  status: {
    usedMicros: number;
    limitMicros: number;
    fractionUsed: number;
    state: string;
    /** Runs in the window whose model has no price, so their cost isn't counted (BOS-3382). Empty when all are priced. */
    unpriced?: { runs: number; models: string[] };
  };
};
export type ActiveRun = RunRow;

export const usd = (micros: number) => `$${(micros / 1e6).toFixed(2)}`;

export type RunRow = {
  id: string;
  companyId: string;
  agent: string | null;
  agentId: string | null;
  ticketId: string | null;
  ticket: string | null;
  model: string | null;
  startedAt: string;
  endedAt?: string | null;
  outcome?: string | null;
  costMicros?: number;
  /** Why it started: the wake's reason and note, and "chat" for the owner chat. */
  purpose?: string | null;
  reason?: string | null;
  note?: string | null;
  /** What started it, kept on the run (BOS-118): "nudge", "wiki upkeep", "owner_chat" and so on. */
  origin?: string | null;
  /** A nudge's sender and why, when a nudge started the run. */
  originFrom?: string | null;
  originNote?: string | null;
  /** The wake's own note, which names the tickets a review run is about. */
  wakeNote?: string | null;
  /** The ticket it was about without being on it (a nudge that named one). */
  runTicketId?: string | null;
  /** That ticket's reference, e.g. "HOL-12", for the "Working on" headline (BOS-254). */
  runTicketRef?: string | null;
  /** Tokens over the run, when the agent reported them (R67). */
  inputTokens?: number | null;
  outputTokens?: number | null;
  cachedReadTokens?: number | null;
  cachedWriteTokens?: number | null;
  /** Peak anonymous resident memory over the run, in bytes (BOS-4036): agent program itself and programs it started. */
  peakAgentMemoryBytes?: number | null;
  peakChildrenMemoryBytes?: number | null;
  /** "subscription" or "api_credit": subscriptions show tokens, API credit shows money. */
  fundingKind?: string | null;
  /** The cost check's result (BOS-1866/3381): "skipped:no_list_price" means this run's money is not counted. */
  costCheck?: string | null;
  priceLookingUp?: boolean;
  /** The funding account the run was paid from, by name (BOS-1943). */
  account?: string | null;
};
/**
 * How much of a run-derived money total has a price (BOS-3381, the same shape the server's `pricedCoverage` returns).
 * A run on a model Boss Man has no price for is stored at $0 (BOS-3208), so a screen shows this beside the total and
 * never a bare figure when `unpricedRuns > 0`. When it is absent (an endpoint that predates it), the total is treated
 * as fully priced: that keeps every older read working, while every money screen this ticket touches sends it.
 */
export type PricedCoverage = { runs: number; pricedRuns: number; unpricedRuns: number; unpricedModels: string[]; unpricedTokens: number; /** BOS-3485: those of `unpricedModels` whose published price is being looked up now. */ lookingUp?: string[]; lookingUpRuns?: number; unknownModels?: string[] };
/** The cost check's stored value for a run whose model has no price (BOS-1866/3208). One constant on the web, as
 * `NO_LIST_PRICE_CHECK` is on the server (BOS-3381): a display path compares against this, never a raw string. */
export const NO_LIST_PRICE_CHECK = "skipped:no_list_price";
export type TranscriptItem = { seq: number; type: string; at: string; event: Record<string, unknown> & { update?: Record<string, unknown> } };
export type Transcript = { run: RunRow & { endedAt: string | null; outcome: string | null; costMicros: number; pricedCoverage?: PricedCoverage }; items: TranscriptItem[]; next: number; more: boolean };

export type EngagementSummary = {
  openByState: Record<string, number>;
  waitingOnRequester: number;
  waitingOnProvider: number;
  waitingOnOther: number;
  spend30dPlanUseUsd: number;
  spend30dPayAsYouGoUsd: number;
  medianDaysToFinish: number | null;
  finishedCount: number;
};
/** `summary` rides on the first row of the owner's first page only (BOS-2427). */
export type EngagementRow = { id: string; title: string; status: string; requester: string; provider: string; budgetCapUsd: number | null; stateSince?: string; summary?: EngagementSummary | null };
export type EngagementView = EngagementRow & {
  scope: string;
  deliverables: string | null;
  acceptanceCriteria: string[];
  spentUsd: number;
  /** The provider's tickets doing the work; absent in the requester's view. */
  tickets?: Array<{ id: string; ref: string | null; title: string; state: string; assignee: string | null; spentUsd: number }>;
  counterTerms: unknown;
  delivery: { summary?: string; refs?: string[] } | null;
  thread: Array<{ from: string; fromCompanyId: string; kind: string; body: string; at: string }>;
};

export type NotifyLevel = "note" | "flag" | "page" | "ask";
export type Notice = {
  id: string;
  companyId: string | null;
  company: string | null;
  agentId: string | null;
  requested: NotifyLevel;
  level: NotifyLevel;
  demotedBy: string | null;
  title: string;
  body: string | null;
  link: string;
  pushedAt: string | null;
  pushError: string | null;
  /** BOS-3724: how many times Boss Man reminded the owner of this open card, on the card's own row (no separate flag). */
  remindedCount?: number;
  /** BOS-3724: when the card's row was last reminded; the feed orders by the later of this and createdAt. */
  remindedAt?: string | null;
  readAt: string | null;
  createdAt: string;
};
/** Unread notices by level and by company id ("none" = no company), ignoring any filter (BOS-1277). */
export type NoticeCounts = { level: Partial<Record<NotifyLevel, number>>; company: Record<string, number> };
export type NoticeFeed = { items: Notice[]; unread: number; counts?: NoticeCounts };
export type NotifySettings = {
  quietHours: { start: string; end: string; timeZone: string } | null;
  agentHourlyCap: number;
  ntfy: { url: string; topic: string; hasToken: boolean } | null;
  /** Which cards go to the phone (BOS-1006): urgent ones by default. */
  phonePush?: "urgent" | "all";
  /** Only "flag" matters now: the Flags tick. */
  pushLevels?: NotifyLevel[];
  publicUrl: string | null;
  /** Phone Approve buttons (BOS-243): on unless switched off. */
  approveButtons?: boolean;
  /** The owner's phone type (BOS-1484); null or missing: not said yet. */
  phoneType?: "android" | "iphone" | "both" | null;
  /** Whether Approve buttons are actually offered, and if not why. */
  approve?: { on: true } | { on: false; why: string };
  /** The ntfy address the phone app must use (the add-on's NTFY_BASE_URL, as the host reports it); null when not known. */
  phoneAddress?: string | null;
  /** The ntfy container's name on the host (for `docker exec`); null when the host doesn't report it. */
  phoneContainer?: string | null;
  /** Whether the "Create phone login" button can work on this host, and if not why (BOS-1004). */
  phoneLogin?: { available: true } | { available: false; why: string };
  /** The last test push: when sent, and when the phone tapped Got it (null: not tapped). */
  phoneTest?: { sentAt: string; confirmedAt: string | null } | null;
};

export type MilestoneStatus = "done" | "late" | "at_risk" | "on_track" | "live_checked" | "no_work" | "no_date";
export type Horizon = "now" | "next" | "later";
/** BOS-4925: one date change on a milestone, with who, when and why; estimated marks a figure taken from the review log. */
export type MilestoneDateChange = { at: string; oldDate: string | null; newDate: string | null; who: string | null; reason: string | null; estimated: boolean };
/** BOS-4925: a milestone's history, the scope when its date was set and the tickets and points added since. */
export type MilestoneHistory = {
  dateSetAt: string | null;
  firstTargetDate: string | null;
  dateSetEstimated: boolean;
  dateChanges: MilestoneDateChange[];
  doneAt: string | null;
  lastFinishedAt?: string | null;
  doneEstimated: boolean;
  scope: { at: string; kind: string; ticketCount: number; points: number; estimated: boolean } | null;
  addedSince: { partial?: true; count: number; points: number; tickets: Array<{ id: string; ref: string; title: string; points: number }> } | null;
};
export type RoadmapMilestone = { id: string; title: string; targetDate: string | null; total: number; done: number; blocked: number; active: number; status: MilestoneStatus; /** The one line saying why (BOS-2579), worked out with the status on the server; null when the badge needs none. */ reason?: string | null; reasonTickets?: Array<{ ref: string; id: string }>; horizon: Horizon; pinned: Horizon | null; forecast: MilestoneForecast; /** When its last ticket was finished; null until it is done (BOS-2560). */ finishedAt?: string | null; /** 8 weekly points, oldest first (BOS-2397). */ burnup?: BurnupPoint[]; /** BOS-2581: the owner asked the CEO to plan a remedy when this turns At risk or Late; off unless turned on. */ ceoManagesRisk?: boolean; /** BOS-2627: the CEO's plan line, shown under the reason while it is At risk or Late; null or absent otherwise. */ ceoPlan?: string | null; /** BOS-4925: date history, the scope when its date was set and what was added since (absent from an older server). */ history?: MilestoneHistory | null };
export type BurnupPoint = { weekEnd: string; done: number; total: number };
export type MilestoneForecast = { pointsDone: number; pointsLeft: number; unsized: number; pace: number; expectedFinish: string | null; daysLate: number };
export type RoadmapObjective = {
  id: string;
  title: string;
  priority: number;
  status: "active" | "done" | "dropped";
  keyResults: Array<{ id: string; title: string; current: number | null; target: number | null; unit: string | null; progress: number | null; readings: Array<{ at: string; value: number; by: string }> }>;
  milestones: RoadmapMilestone[];
};
export type RoadmapCompany = { id: string; name: string; objectives: RoadmapObjective[] };

export type RoadmapFeature = {
  id: string;
  title: string;
  status: FeatureStatus;
  rank: number | null;
  horizon: Horizon | null;
  /** Where it sits: now, next, later, or released (its own folded list). */
  column: Horizon | "released";
  priority: number;
  releasedAt: string | null;
  objective: { id: string; title: string; priority: number } | null;
  publicSummary: string | null;
  showPublicly: boolean;
  tickets: { total: number; done: number };
  /** BOS-4379: ticket counts by stage, and a few words on what holds approved work; absent from an older server. */
  progress?: FeatureProgress | null;
  milestones: Array<{ id: string; title: string; targetDate: string | null; pinned: Horizon | null; progress?: FeatureProgress | null }>;
};
export type FeatureRoadmapCompany = { id: string; name: string; features: RoadmapFeature[] };

export type PlanNode = {
  id: string;
  kind: "ticket" | "engagement" | "decision";
  /** The ticket's reference, e.g. BOS-458; null for engagements and decisions. */
  ref: string | null;
  title: string;
  state: string;
  open: boolean;
  link: string;
  assignee: string | null;
  project: string | null;
  layer: number;
  blocked: boolean;
  causes: string[];
  holdingUp: number;
};
export type Plan = { nodes: PlanNode[]; edges: Array<{ id: string; from: string; to: string }>; columns: string[][]; startHold?: { reason: string; tickets: Array<{ id: string; title: string; link: string }> } | null };
/** One link of a ticket's whole wait chain (BOS-3715): a ticket with its state and assignee, or a card/engagement. */
export type WaitChainLink = { kind: "ticket" | "engagement" | "decision"; id: string; ref: string | null; title: string; state: string; /** BOS-3711: the blocker's lane facts, so an owner-waiting blocker reads "waiting for you" in the chain too. Absent from an older server. */ reviewStage?: "awaiting_review" | "merging" | "held" | "checking" | "held_before_review" | null; waitingOnOwner?: boolean; assignee: string | null; open: boolean; until?: "merged" | "done"; depth: number; link: string };
export type TicketLinks = {
  waitsOn: Array<{ dependencyId: string; kind: "ticket" | "engagement" | "decision"; id: string; /** A blocking ticket's number (BOS-3163); absent for cards and engagements and from an older server. */ number?: number | null; title: string; state: string; /** BOS-3636: the blocker's Board review sub-lane and whether it waits on the owner, so the line names its lane ("approved, waiting to merge"), not its stored state. Absent from an older server. */ reviewStage?: "awaiting_review" | "merging" | "held" | "checking" | "held_before_review" | null; waitingOnOwner?: boolean; open: boolean; until?: "merged" | "done"; link: string; /** BOS-4167: ticket references named on a decision card, resolved in its company. */ refs?: Record<string, { ticketId: string; ref: string; title: string }> }>;
  blocks: Array<{ dependencyId: string; id: string; title: string; state: string; link: string }>;
  /** BOS-3715: every link the ticket waits on to the end, and whether the chain was cut (a cycle or very deep). Absent from an older server. */
  chain?: { links: WaitChainLink[]; chainEnds: boolean };
};

/** One ticket in the ticket page's Related section. */
export type RelatedTicket = { id: string; ref: string | null; title: string; state: string; cancelled: boolean; /** BOS-3711: the same lane facts as the Board, so the tag agrees with it (absent from an older server). */ reviewStage?: "awaiting_review" | "merging" | "held" | "checking" | "held_before_review" | null; waitingOnOwner?: boolean; /** On a "Waits on" row: when the wait ends (BOS-989). */ until?: "merged" | "done" };
export type TicketRelated = { feature: { id: string; title: string; status: string } | null; parent: RelatedTicket | null; subtasks: RelatedTicket[]; peers: RelatedTicket[]; waitsOn: RelatedTicket[]; blocks: RelatedTicket[]; mentioned: RelatedTicket[] };

/** Today's date in the browser's time zone, YYYY-MM-DD. */
export const today = () => new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());

// ---------- Feature requests ----------
export type Importance = "nice_to_have" | "important" | "critical";
export const IMPORTANCES: Importance[] = ["nice_to_have", "important", "critical"];
export const IMPORTANCE_LABEL: Record<Importance, string> = { nice_to_have: "Nice to have", important: "Important", critical: "Critical" };
export type FeatureStatus = "idea" | "considering" | "planned" | "in_progress" | "released" | "declined";
export const FEATURE_STATUSES: FeatureStatus[] = ["idea", "considering", "planned", "in_progress", "released", "declined"];
export const FEATURE_STATUS_LABEL: Record<FeatureStatus, string> = { idea: "Idea", considering: "Considering", planned: "Planned", in_progress: "In progress", released: "Released", declined: "Declined" };
export type Driver = { id: string; companyId: string; name: string; weight: number; position: number };
export type FeatureArea = { id: string; companyId: string; name: string; position: number };
export type Feature = {
  id: string;
  /** BOS-1516: the owner's Priority 1 switch. */
  priorityOne?: boolean;
  companyId: string;
  areaId: string | null;
  parentId: string | null;
  title: string;
  description: string | null;
  status: FeatureStatus;
  effort: number | null;
  /** A person's 1 (most important) to 5 ordering; null until ranked. */
  rank: number | null;
  /** Pinned roadmap column; null follows the status. */
  horizon: Horizon | null;
  driverScores: Record<string, number | null>;
  milestoneId: string | null;
  objectiveId: string | null;
  portalVisible: boolean;
  /** Marked "keep off the portal (sensitive)"; the default never overrides it. */
  keepOffPortal: boolean;
  /** Why someone kept it off the portal, in their own words; null when nobody said why. */
  keepOffReason: string | null;
  publicSummary: string | null;
  /** The title visitors see on the portal; null falls back to the summary's first line (BOS-991). */
  publicTitle: string | null;
  showPublicly: boolean;
  /** Why the feature is on or off the portal: onPortal, or the reason it is held off (BOS-957). */
  portal?: { onPortal: boolean; reason: "sensitive" | "security" | "needs public summary" | null };
  /** Whether visitors actually see it, by the portal's own rule (BOS-1496). */
  portalShow?: PortalShowVerdict;
  createdAt: string;
  updatedAt: string;
  releasedAt: string | null;
  /** The follow-up after release: when it is due, and what the owner answered (Keep, Change or Drop). */
  goalCheckDueAt?: string | null;
  goalCheckAnswer?: string | null;
  goalCheckAnsweredAt?: string | null;
  demand: number;
  insightCount: number;
  customerCount: number;
  value: number;
  demandPart: number;
  priority: number;
  /** When its latest task last changed state (BOS-2454); null with no tasks. */
  lastMovedAt?: string | null;
  tickets: { total: number; done: number; items: Array<{ id: string; title: string; state: string; outcome: string | null; assignee: string | null }> };
};
export type ScoredFeatures = { settings: { demandWeight: number; ceoTriage: boolean }; drivers: Driver[]; maxDemand: number; features: Feature[] };
export type FeedbackSettingsView = { demandWeight: number; ceoTriage: boolean; portalEnabled: boolean; portalToken: string | null; portalTitle: string | null; portalIntro: string | null; portalBackUrl: string | null; portalBackText: string | null; hasLogo: boolean; portalUrl: string | null; confirmByEmail: boolean; confirmLinkHours: number; rememberAddressDays: number; portalAtBareAddress?: boolean; emailReady: boolean; drivers: Driver[]; areas: FeatureArea[] };
export type NoteSummary = { id: string; companyId: string; title: string | null; text: string; source: string; state: "unprocessed" | "processed" | "archived"; untrusted: boolean; createdAt: string; customer: string | null; insightCount: number; features: Array<{ id: string; title: string; status: FeatureStatus }> };
export type Insight = { id: string; noteId: string; featureId: string; importance: Importance; highlight: string | null; createdBy: string; createdAt: string };
export type NoteDetail = {
  note: Omit<NoteSummary, "customer" | "insightCount" | "features"> & { customerId: string | null; processedAt: string | null };
  customer: { id: string; name: string; email: string | null; segment: string | null } | null;
  insights: Array<Insight & { feature: { id: string; title: string; status: FeatureStatus } }>;
  suggestions: Array<{ id: string; title: string; status: FeatureStatus; score: number; shared: string[] }>;
};
export type FeatureDetail = {
  feature: Feature;
  drivers: Driver[];
  settings: { demandWeight: number };
  maxDemand: number;
  subfeatures: Feature[];
  insights: Array<Insight & { fromSubfeature: boolean; note: { id: string; title: string | null; text: string; source: string; untrusted: boolean; createdAt: string }; customer: { id: string; name: string; segment: string | null } | null }>;
  tickets: Array<{ id: string; title: string; state: string; outcome: string | null; assignee: string | null }>;
};
