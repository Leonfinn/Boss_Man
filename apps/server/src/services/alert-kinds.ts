// One table of alert kinds (DR-017 A, BOS-469). Every alert Boss Man raises names a kind here; the
// ladder reads its highest rung, how to build its cause key, and the condition that says its cause is
// gone (DR-016, closed by alert-clearing.ts). A kind may reach the owner only when its row says so:
// this is an allow-list, so a new alert cannot quietly start landing in the owner's queue.
//
// The rung names are the alert ladder's own (alert-ladder.ts): "scrum_master", "ceo", "owner".
//
// The condition rows are DR-016's, and their checker is the one closer in alert-clearing.ts (BOS-470).
// They are declared here so a kind's row carries its own closer; the closer matches on `kind`, so the
// two never disagree about what would close a card.
import type { Repeat } from "./card-keys.js";

export type ClearWhen =
  | { kind: "runActive"; runId: string }
  | { kind: "agentRanOk"; agentId: string }
  | { kind: "ticketDone"; ticketId: string }
  | { kind: "ticketLeft"; ticketId: string; state: string }
  /** Start-failure cards name the wake that failed: the runner must be connected and that wake must have started. */
  | { kind: "runnerConnected"; companyId: string; wakeId?: string }
  /** Usage-limit cards: the account has room again (the same test as the scheduler's account pick). */
  | { kind: "limitReset"; fundingSourceId: string }
  /**
   * An auth and credit-failure card's closer (BOS-469): a clean run on that account. A revoked key or an
   * empty credit balance leaves the quota windows untouched, so "room again" is true at once; only a
   * clean run proves the credential is fixed.
   */
  | { kind: "accountRanOk"; fundingSourceId: string }
  /** No-progress cards (BOS-593): a work run in that company has finished cleanly since the card was raised. */
  | { kind: "companyRanOk"; companyId: string }
  /** A roadmap feature that had no open ticket now has one (BOS-595, closer in alert-clearing.ts). */
  | { kind: "featureHasTicket"; featureId: string }
  /** Server-health cards (BOS-640): the rule has stayed under its level for 30 minutes. */
  | { kind: "serverCalm"; rule: "memory" | "freezes" }
  /** BOS-4032: the runners' and other containers' memory limits fit the machine again (the launcher's last budget). */
  | { kind: "runnerMemoryFits" }
  /** BOS-4103: the server's and database's memory is under 70% of their limits again (the launcher's last reading). */
  | { kind: "reservedMemoryOk" }
  /** The cost sanity check's card (BOS-1866): the company's latest checked runs are all in band. */
  | { kind: "costBackInBand"; companyId: string }
  /** The idle-slots alert (BOS-1881): free slots no longer outnumber the startable Ready tickets, or nobody is idle. */
  | { kind: "idleSlotsGone"; companyId: string }
  /** The daily-backup alert (BOS-2176): a new automatic backup was saved, so the newest is under 36 hours old. */
  | { kind: "backupFresh" }
  /** The landing-turn-late alert (BOS-2359): the named ticket no longer holds the landing turn. */
  | { kind: "landingTurnEnded"; companyId: string; ticketId: string }
  /** A failing sweep step's card (BOS-2160): the step ran without an error in the last pass. */
  | { kind: "sweepStepOk"; step: string }
  /** A host warning's alert (BOS-2674): the host no longer reports that failing check or stopped add-on. */
  | { kind: "hostWarningGone"; key: string }
  /** A release-result watch alert (BOS-4769): the GitHub releases list was read successfully again. */
  | { kind: "releaseResultWatchOk"; key: string }
  /** BOS-3397: an owner follow-up notice ("the CEO has not answered"): the CEO's card it follows is no longer open. */
  | { kind: "ceoCardAnswered"; decisionId: string }
  /**
   * A token-expiry card (BOS-2825): the secret has a newer version than the one the card named, so a new value
   * was saved; or its end date no longer matches the one the card named (changed or cleared, BOS-4012). The
   * version alone would miss a token replaced early but saved without a new date, and a date changed on its own.
   */
  | { kind: "secretReplaced"; secretId: string; version: number; expiresAt?: string | null }
  /** The cost repair's held card (BOS-3206): the owner applied it anyway, so the held marker is gone. */
  | { kind: "costRepairReleased"; companyId: string }
  /** The Google sign-in card (BOS-3379): agy on the company's runner says it is signed in again. */
  | { kind: "googleSignedIn"; fundingSourceId: string; companyId?: string }
  /** The ChatGPT sign-in card (BOS-4885): the company's runner is signed in again, or the owner no longer wants it to be. */
  | { kind: "chatgptSignedIn"; companyId: string }
  /** The Google-agents-stopped card (BOS-4616): the company's runner starts agy again. */
  | { kind: "googleAgyStarts"; companyId: string }
  /** The owner's Google-agents-stopped card (BOS-4616): the CEO can act again, so the next reading tells it instead. */
  | { kind: "ceoCanAct"; companyId: string }
  /** BOS-5088: the CEO-cannot-work owner card's cause (a shared start-hold code) is gone. */
  | { kind: "ceoStartCauseGone"; companyId: string; cause: string }
  /** The watchdog's card for one rule (BOS-5038): none of the flags it lists is still open. */
  | { kind: "watchdogFlagsClosed" };

/**
 * DR-085 (BOS-3245): "fixer" is the rung below the Scrum Master, held by the agent a stuck-work rule names (the
 * waiting ticket's assignee, the infra engineer). Only fault cards (stuck-ledger.ts) start there.
 */
export type AlertRung = "fixer" | "scrum_master" | "ceo" | "owner";

/** What a raise says about itself, when it doesn't bring its own condition or cause key. */
export type AlertCause = {
  /**
   * The company the alert is about. The ladder sets it from the raise (BOS-498); a key built here that is
   * unique across companies must carry it.
   */
  companyId?: string;
  /**
   * The funding source the alert is about, for account outages (one card per account, DR-017 B).
   * `auth` is set for a credential/credit failure, which closes only on a clean run (not on "room again").
   * BOS-5088: `notAccountAuth` is set for an auth-type failure that is not a refused AI account (a git or
   * workspace failure, or a failed check whose output says 401), so it gets its own card key and can never
   * hide or replace the account's refusal card.
   * `resetsAt` is when the account's quota window resets, as the raises that fold into the card report it
   * last (BOS-1425), so the folded card always names the current reset time.
   */
  account?: { fundingSourceId: string; name: string; window?: string; auth?: boolean; notAccountAuth?: boolean; resetsAt?: string | null };
  /** BOS-3701: when the account's used-up period began; one card per account and period. */
  usedUpSince?: string;
  /** The agent ids the card names, for a grouped card's text and its clean-run closer. */
  agents?: Array<string | null | undefined>;
  /** The run a stalled/self/heartbeat alert is about, when its key doesn't carry it. */
  runId?: string | null;
  /** A runner boot (DR-017 B): everything a restart leaves behind folds into one card per boot. */
  runnerId?: string;
  bootId?: string;
  /** DR-085 (BOS-3245): a stuck-work fault's key (one card per key) and the words its folded heading starts with. */
  faultKey?: string;
  faultWords?: string;
  /** BOS-5088: the shared start-hold code that stops the CEO working (one owner card per company and code). */
  ceoBlockedCause?: string;
};

/** DR-085: both fault kinds fold on the fault key and say how many times the ledger found it. */
const faultGroup = (c: AlertCause) => (c.companyId && c.faultKey ? `fault:${c.companyId}:${c.faultKey}` : null);
const faultTitle = (c: AlertCause, n: number) => `${c.faultWords ?? "Stuck work"}${n > 1 ? ` (found ${n} times)` : ""}`;

export type AlertKindRow = {
  /** The highest rung this card may reach. A CEO-ceiling card never falls through to the owner (DR-015). */
  topRung: AlertRung;
  /** The cause key: raises with the same key fold into one card (DR-017 B). */
  groupBy?: (cause: AlertCause) => string | null;
  /** The conditions that close the card when its cause is gone (DR-016). */
  clearWhen?: (cause: AlertCause) => ClearWhen[];
  /** The heading of a folded card, e.g. "Claude Max: 3 runs failed on the weekly limit (Brains, Zippy)". */
  title?: (cause: AlertCause, count: number) => string | undefined;
  /**
   * BOS-3397: a kind ending in `_owner` says how it reaches the owner. `followsCeoCard` names the CEO-tier kind whose card
   * it follows ("the CEO has not answered"): it is raised only while that card is open and no ticket names the cause, and it
   * closes with `ceoCardAnswered` (owner-follow-up.ts). `startsWithOwner` gives the reason a kind starts with the owner and
   * follows no CEO card. alert-kinds.test.ts fails a `_owner` kind that has neither.
   */
  followsCeoCard?: string;
  startsWithOwner?: string;
  /** BOS-4788: how soon after its answer the same key may raise again (default a day). "once": never. */
  repeat?: Repeat;
};

const LOOP_REPEAT_MS = 60 * 60_000;

/** A clean run by any agent named on the card says its loop is over (DR-017 E). */
const ranOk = (cause: AlertCause): ClearWhen[] => {
  const ids = [...new Set((cause.agents ?? []).filter((x): x is string => !!x))];
  return ids.slice(0, 1).map((agentId): ClearWhen => ({ kind: "agentRanOk", agentId }));
};

/**
 * Every kind of alert Boss Man raises. The comment above each names its raise site(s);
 * `alert-kinds.test.ts` lists the raise sites in the source and checks that each names a row here,
 * so no alert can ship without one.
 */
export const ALERT_KINDS = {
  // sweeps.ts stalledRuns: the run spoke, then went quiet. Keep waiting / Cancel run are agent actions.
  stalled_run: {
    topRung: "ceo",
    // The stall sweep frees the key itself, so "Keep waiting" holds as long as it says.
    repeat: "once",
    clearWhen: (c) => (c.runId ? [{ kind: "runActive", runId: c.runId }] : []),
  },
  // run-time-limit.ts (BOS-846): a run was stopped for passing the owner's per-run time limit. The limit is the
  // owner's own setting, so the card starts with them. One card per stopped run; it doesn't clear by itself.
  run_time_limit: {
    topRung: "owner",
  },
  // sweeps.ts hungRuns (BOS-3363): a run silent past its hung limit on a connected runner was stopped and its work queued
  // again. Boss Man already acted; the CEO hears of it and looks at the model if it repeats. One card per stopped run.
  hung_run: {
    topRung: "ceo",
  },
  // sweeps.ts hungRuns (BOS-3528): during an update or wrap-up drain, a run silent inside a long command (not a check script)
  // holds the update. Boss Man doesn't stop real work early, so the CEO is told once; the run speaking or ending clears it.
  hung_drain_command: {
    topRung: "ceo",
    clearWhen: (c) => (c.runId ? [{ kind: "runActive", runId: c.runId }] : []),
  },
  // github-watch.ts (BOS-1393): the GitHub watcher can't read the repo (bad token, missing permission, repo not found).
  // The owner's own token and setting, so it starts with them; one card per project, withdrawn by the watcher itself on the next good pass.
  github_watch: {
    topRung: "owner",
  },
  // release-result-watch.ts (BOS-4769): the GitHub releases list couldn't be read for a day, so releases' install results
  // are not being woken for. The CEO can find out what is wrong and ask the owner for a token if needed; one card per
  // repository, closes by itself (releaseResultWatchOk) on the next good read.
  release_result_watch_unreadable: {
    topRung: "owner",
  },
  // github-calls.ts (BOS-4245): more than 5 GitHub calls refused in one UTC hour. CEO checks token access/suspension.
  github_calls_refused: {
    topRung: "ceo",
  },
  // github-calls.ts (BOS-4245): github_call_counts passed its 20 MB ceiling after the daily 90-day prune.
  github_calls_table_size: {
    topRung: "ceo",
  },
  // branch-clashes.ts (BOS-4470): branch_clashes passed its 10 MB ceiling after the daily 90-day prune.
  branch_clashes_table_size: {
    topRung: "ceo",
  },
  // housekeeping.ts (BOS-4755): runner_events passed its 8 GB ceiling after the daily age and size prune.
  runner_events_table_size: {
    topRung: "ceo",
  },
  // github-rate-limit.ts (BOS-4319): GitHub answered a call with a rate-limit refusal; Boss Man holds calls to that repo until the named time.
  github_rate_limited: {
    topRung: "ceo",
  },
  // merge-status.ts sweepCiBranches (BOS-4308): a CI branch sweep saw more than 25 live bossman-ci/* branches or more than 5 consecutive delete failures.
  ci_branch_sweep: {
    topRung: "ceo",
  },
  // sweeps.ts missedWork (BOS-1015): a ticket woken again and again with nothing running on it. The Scrum Master
  // settles it first, then the CEO; it reaches the owner only if the CEO escalates it.
  looks_stuck: {
    topRung: "ceo",
  },
  // app.ts, the watchdog's trip notice (BOS-1015): the Scrum Master paused itself. It starts at the CEO.
  watchdog_trip: {
    topRung: "ceo",
  },
  // sweeps.ts longTicketlessRuns: a run with no ticket going for a long time.
  ticketless_run: {
    topRung: "ceo",
  },
  // scheduler.ts wake(): the self-wake limit and the chain-depth loop. A loop that carries on after its answer is news
  // again after an hour, not a day.
  self_wake: {
    topRung: "ceo",
    repeat: LOOP_REPEAT_MS,
    clearWhen: ranOk,
  },
  chain_loop: {
    topRung: "ceo",
    repeat: LOOP_REPEAT_MS,
    clearWhen: ranOk,
  },
  ticketless_limit: {
    topRung: "ceo",
    repeat: LOOP_REPEAT_MS,
    clearWhen: ranOk,
  },
  // scheduler.ts nudge(): two agents nudging each other.
  nudge_loop: {
    topRung: "ceo",
    repeat: LOOP_REPEAT_MS,
  },
  // scheduler.ts flagFailedStart(): a wake that could not start. A runner that is offline gets no card
  // (DR-017 D, BOS-480): the runner watch owns it. The card closes once the runner is back and that wake
  // has started (DR-017 E).
  could_not_start: {
    topRung: "ceo",
  },
  // scheduler.ts flagNoServingSource(): an agent's model fits none of the company's funding sources, so no run
  // can be booked to the right account (BOS-3609). Closes once the agent runs OK again on a source that fits.
  no_serving_source: {
    topRung: "ceo",
    clearWhen: (c) => (c.agents?.[0] ? [{ kind: "agentRanOk", agentId: c.agents[0] }] : []),
  },
  // loop-guards.ts failure(): the same failure has come back three times.
  repeated_failure: {
    topRung: "ceo",
  },
  // The same, when the failure names an account limit or auth error (DR-015 D, BOS-469 point 3): the
  // owner, one card per account, naming the agents instead of one card per run.
  account_limit: {
    topRung: "owner",
    // The key names the company too (BOS-498): the dedupe key is unique across companies, so without it one
    // company's open card on a shared funding source would swallow another company's raise.
    groupBy: (c) =>
      c.companyId && c.account
        ? `account:${c.companyId}:${c.account.fundingSourceId}:${c.account.notAccountAuth ? "other-auth" : "account_limit"}`
        : null,
    title: (c, n) => {
      // BOS-5088: an auth or credit card keeps its first full question, with the steps to fix it, when the same
      // failure comes back; only a usage-limit card rewrites its heading with the count. alert-ladder's append
      // replaces a usage-limit card's question and closing rule if a refusal joins it.
      if (c.account?.auth) return undefined;
      return `${c.account?.name ?? "An account"}: ${n} run${n === 1 ? "" : "s"} failed on ${c.account?.window ?? "a usage limit"}${c.agents?.length ? ` (${c.agents.length} agent${c.agents.length === 1 ? "" : "s"})` : ""}`;
    },
    // A usage limit lifts when the account has room again; an auth or credit failure does not, because
    // a revoked key leaves the quota windows empty. That one waits for a clean run on the account.
    clearWhen: (c) => {
      if (!c.account) return [];
      const src = c.account.fundingSourceId;
      // "company" is the fallback key when the error named no account: there is no single source to watch,
      // so watch a clean run by any agent the card names.
      if (src === "company") return c.account.auth ? ranOk(c) : [];
      return c.account.auth ? [{ kind: "accountRanOk", fundingSourceId: src }] : [{ kind: "limitReset", fundingSourceId: src }];
    },
  },
  // account-used-up.ts afterRun and noteHeld (BOS-3701): the provider refused a run for a usage limit, so the account's
  // agents wait for its reset. One raise per company, account and used-up period (account-used-up.ts records each), and
  // a later period folds into the account's card while it is still open; the stall and no-verdict sweeps add
  // their line to it, naming the account (no title: the heading stays the first raise's "<account> is used up until <time>.
  // N agents are waiting."). It goes to the CEO; the `_owner` row below is used instead when the CEO can't run.
  // It closes on a clean run on the account.
  account_used_up: {
    topRung: "ceo",
    groupBy: (c) => (c.companyId && c.account ? `used-up:${c.companyId}:${c.account.fundingSourceId}` : null),
    clearWhen: (c) => (c.account ? [{ kind: "accountRanOk", fundingSourceId: c.account.fundingSourceId }] : []),
  },
  account_used_up_owner: {
    topRung: "owner",
    startsWithOwner: "no funding source has room for the CEO either, so the CEO can't take the card (BOS-3701)",
    groupBy: (c) => (c.companyId && c.account ? `used-up-owner:${c.companyId}:${c.account.fundingSourceId}` : null),
    clearWhen: (c) => (c.account ? [{ kind: "accountRanOk", fundingSourceId: c.account.fundingSourceId }] : []),
  },
  // loop-guards.ts reviewRound(): a review round that keeps coming back.
  review_loop: {
    topRung: "ceo",
  },
  // progress.ts review with no verdict, and sweeps.ts stalledReviews: a reviewer who never gives one.
  review_no_verdict: {
    topRung: "ceo",
  },
  review_stall: {
    topRung: "ceo",
  },
  // progress.ts silent runs: an agent that worked a long time without posting on the ticket.
  silent_run: {
    topRung: "ceo",
  },
  // progress.ts unproven: a ticket whose cause has only been "likely / not proven" for hours.
  unproven_cause: {
    topRung: "ceo",
    // One per note: the sweep goes on matching an unchanged note.
    repeat: "once",
  },
  // Everything a runner restart leaves behind (DR-017 B, BOS-480): one card per runner boot, not one per run.
  runner_boot: {
    topRung: "ceo",
    groupBy: (c) => (c.runnerId && c.bootId ? `runner-boot:${c.runnerId}:${c.bootId}` : null),
    title: (_c, n) => `${n} run${n === 1 ? "" : "s"} didn't start after a runner restart`,
  },
  // watchdog.ts quotaHeldAlerts (BOS-450, BOS-1425): a wake held by the subscription usage limit for too long.
  // One card per account and limit window, naming every held wake, not one card per wake (which buried the
  // CEO on the night of 13–14 Nov). It closes once the account has room again, by the same test the scheduler uses.
  quota_held: {
    topRung: "ceo",
    groupBy: (c) => (c.companyId && c.account ? `quota-held:${c.companyId}:${c.account.fundingSourceId}:${c.account.window ?? "usage"}` : null),
    title: (c, n) =>
      `${c.account?.name ?? "An account"} has no room: ${n} wake${n === 1 ? "" : "s"} held by its ${c.account?.window ?? "usage"} limit${c.account?.resetsAt ? `, resets ${c.account.resetsAt}` : ""}`,
    clearWhen: (c) => (c.account ? [{ kind: "limitReset", fundingSourceId: c.account.fundingSourceId }] : []),
  },
  // deploys.ts finishTag / runTag (DR-033): a deploy tag that couldn't be moved after a successful deploy,
  // or a runner offline for 30 minutes with the move waiting. The deploy stands; the CEO fixes the host settings
  // or tells the owner. One card per deploy.
  deploy_tag: {
    topRung: "ceo",
  },
  // no-progress.ts (BOS-593, N4): a company with work waiting and no clean run for an hour, or one error
  // hitting several agents. One card per company. It may reach the owner: a stopped company usually can't
  // run its own CEO either (HolidayHours went two days unseen that way). Closes on the company's next clean run.
  no_progress: {
    topRung: "owner",
  },
  // opencode-vacuum.ts (BOS-622): the runner killed the OpenCode prune's one-off VACUUM at its cap. One card per runner per day.
  opencode_vacuum_cut: {
    topRung: "ceo",
  },
  // runner-oom.ts (BOS-4036): the runner container's cgroup oom_kill counter rose (a process in the runner was killed for memory).
  // Stops at the CEO; folds repeated kills into the open card for the same runner so the CEO is told once.
  runner_oom_kill: {
    topRung: "ceo",
    // Raised only when a new kill happens, never for one already told: a kill after the answer is always news.
    repeat: 0,
    groupBy: (c) => (c.runnerId ? `runner-oom:${c.runnerId}` : null),
    title: (_c, n) => `Runner killed processes for memory (${n} incidents)`,
  },
  // watchdog.ts spareCapacity (BOS-659): the company is under-used while work waits, and picking the
  // next ticket is a judgement call. Stops at the CEO; one card per company folds the stretches together.
  spare_capacity: {
    topRung: "ceo",
    // The watchdog raises once per quiet stretch; a company can be busy and quiet again within minutes.
    repeat: 60 * 60_000,
    groupBy: (c) => (c.companyId ? `spare-capacity:${c.companyId}` : null),
    title: (_c, n) => `Spare capacity: ${n} checks found the company under-used while work waits`,
  },
  // watchdog.ts ruleCards (BOS-5038): nobody is picked as Scrum Master, so the stuck tickets that need a choice go on one
  // card per rule. The watchdog keeps the list up to date itself, so nothing folds here. Stops at the CEO.
  watchdog_rule: {
    topRung: "ceo",
    // The flags' own back-off already spaces the repeats; this only stops a second card minutes after an answer.
    repeat: 60 * 60_000,
    clearWhen: () => [{ kind: "watchdogFlagsClosed" }],
  },
  // server-health.ts (BOS-640): the server's rss passed 60% of the memory it may use, or rose more than
  // 1 GiB an hour for two hours. The CEO can ask for the update or the restart; it never reaches the owner
  // by itself. Closes once memory has been under the level for 30 minutes (serverCalm).
  server_memory: {
    topRung: "ceo",
    clearWhen: () => [{ kind: "serverCalm", rule: "memory" }],
  },
  // server-health.ts (BOS-640): more than 10 freezes over a second in 10 minutes. Only the owner can
  // approve the update or restart the server, so it starts with them. Closes after 30 calm minutes.
  server_freezes: {
    topRung: "owner",
    clearWhen: () => [{ kind: "serverCalm", rule: "freezes" }],
  },
  // check-limit.ts runnerBudgetWatch (BOS-4032): the runners' and other containers' memory limits add up to more than the
  // machine less its reserve. Starts with the CEO; only the owner can change the host's .env, so the CEO may hand it on.
  // Closes once the launcher's budget fits again (runnerMemoryFits).
  runner_memory_over: {
    topRung: "owner",
    clearWhen: () => [{ kind: "runnerMemoryFits" }],
  },
  // check-limit.ts runnerBudgetWatch (BOS-4103): this install's server or database has used 80% of its memory limit. Starts with the
  // CEO, who can hand it on; only the owner can change the host's .env. Closes once every one is under 70% (reservedMemoryOk).
  reserved_memory_near: {
    topRung: "owner",
    clearWhen: () => [{ kind: "reservedMemoryOk" }],
  },
  // merge-failures.ts (BOS-1461): three failed merge attempts with the same reason in 30 minutes. Stops at the CEO;
  // closes by itself (mergeFailuresCalm) after 30 minutes without another of that reason.
  merge_failures: {
    topRung: "ceo",
  },
  // cost-check.ts (BOS-1866): a run's recorded cost is far from its tokens at list price. Stops at the CEO, never the
  // owner; one card per company, closes by itself (costBackInBand) once the latest checked runs are in band.
  cost_out_of_band: {
    topRung: "ceo",
  },
  // cost-check.ts (BOS-3383): the first run on a funding source whose model has no list price, so its cost is counted as
  // nothing. Stops at the CEO, never the owner; one card per funding source and model, closed by itself
  // (unpricedModelGone) once Boss Man has a price for the model or the source changes kind.
  unpriced_model: {
    topRung: "ceo",
  },
  // model-prices.ts (BOS-3485): a model's published price moved by more than 2x, so the new price is held and the old one
  // keeps being used until the CEO applies or keeps it. Stops at the CEO, never the owner; one card per company, provider
  // and model, closed by itself (priceHeldGone) once nothing is held for it.
  price_change_held: {
    topRung: "ceo",
  },
  // model-prices.ts (BOS-3485): a provider's price list has not been readable for a day. Stops at the CEO; one card per
  // company and provider, closed by itself (priceSourceRead) once the list is read again.
  price_source_unread: {
    topRung: "ceo",
  },
  // spend-reconcile.ts (BOS-3207): a month's recorded cost is outside 0.4 to 1.5 of its runs' tokens at list price.
  // Stops at the CEO, never the owner; one card per company and month, closed by itself (spendReconcileClosed) once
  // the month is back in band or a month after it ended.
  spend_reconcile: {
    topRung: "ceo",
    // The key already holds the month, and the check flags that month again every day.
    repeat: "once",
  },
  // cost-repair.ts (BOS-3206): the one-time correction of the past cost rows was held back because November's
  // token-priced total fell outside the $10K-$25K the analysis expected. Stops at the CEO, never the owner; one card
  // per company, closed by itself (costRepairReleased) once the owner applies it anyway and the held marker is gone.
  cost_repair_held: {
    topRung: "ceo",
    // A one-time correction of past rows: "not worth changing" is a final answer.
    repeat: "once",
  },
  // antigravity.ts / app.ts (BOS-3379): Google's agy on the runner says it is signed out, so Google agents wait. Only
  // the owner can sign in to their Google Account, so it goes to the owner; one card per company, closed by itself
  // (googleSignedIn) once a reading says signed in again.
  google_signin: {
    topRung: "owner",
  },
  // chatgpt-signin.ts (BOS-4885): the owner's ChatGPT sign-in on a runner stopped working by itself. Only the owner can sign in
  // to their own account, so it goes to the owner; one card per company, closed by itself (chatgptSignedIn).
  chatgpt_signin: {
    topRung: "owner",
  },
  // app.ts (BOS-4616): the runner isn't starting Google's agy (it no longer keeps other programs from its sign-in, or that
  // couldn't be confirmed twice running), so Google agents wait. The owner can't fix it and no sign-in helps; the CEO can move
  // the agents to another model. Stops at the CEO; one card per company, closed by itself (googleAgyStarts). The `_owner` row is
  // used instead while the CEO can't act, and also closes once it can (ceoCanAct); one card per stop, opened again if the CEO
  // gets stuck again (BOS-4653, google-stopped-card.ts).
  google_agy_stopped: {
    topRung: "ceo",
  },
  google_agy_stopped_owner: {
    topRung: "owner",
    startsWithOwner: "the CEO is on Google itself, or can't run for another reason, so only the owner can move it or the agents to another model (BOS-4616)",
  },
  // idle-slots-alert.ts (BOS-1881): free run slots outnumbered the startable Ready tickets, with an agent idle, for 30
  // minutes. Stops at the CEO, never the owner; one card per company, closes by itself (idleSlotsGone).
  // BOS-2358 replaced the rule: no non-chat work run for 15 minutes while a Ready or In-progress ticket of an unpaused
  // agent waits; the card lists why each isn't running. Still the CEO's card.
  idle_slots: {
    topRung: "ceo",
  },
  // The same alert 30 minutes after the CEO's card, if still true: an info notice on the owner's queue (BOS-2358).
  idle_slots_owner: {
    topRung: "owner",
    followsCeoCard: "idle_slots",
  },
  // landing-turn-eta.ts (BOS-2359): a landing turn held for more than twice the usual GitHub wait. Stops at the CEO,
  // never the owner; one card per ticket's turn, closes by itself (landingTurnEnded) when that ticket's turn ends.
  landing_turn_late: {
    topRung: "ceo",
  },
  // daily-backup.ts (BOS-2176): the newest automatic database backup is over 36 hours old. Only the owner can start the
  // backup service or free the disk on the host, so it starts with them: one card, closed by itself (backupFresh).
  daily_backup_stale: {
    topRung: "owner",
    clearWhen: () => [{ kind: "backupFresh" }],
  },
  // host-warnings.ts (BOS-2674): a failing check or stopped add-on in 2 host reports in a row. The CEO looks first and
  // never hands it to the owner by default; one card per warning, closes by itself (hostWarningGone).
  host_warning: {
    topRung: "ceo",
    clearWhen: () => [],
  },
  // The same warning 30 minutes after the CEO's card, if the CEO has not answered it: an info notice on the owner's
  // queue (BOS-2721), as idle_slots_owner does. Closes by itself with the warning.
  host_warning_owner: {
    topRung: "owner",
    clearWhen: () => [],
    followsCeoCard: "host_warning",
  },
  // sweep-step-guard.ts (BOS-2160): a background safety step failed in 3 sweeps in a row. One card per step, closes by
  // itself (sweepStepOk) after the step's next success. It can reach the owner, who alone can restart the server; where
  // it starts is the guard's call (BOS-4786).
  sweep_step_failing: {
    topRung: "owner",
  },
  // token-expiry.ts (BOS-2825): a GitHub or Claude token's own end date is within 7 days (or already past). Only the
  // owner can make a new token and paste it in, so it starts with them: one card per secret, closed by itself
  // (secretReplaced) once a new value is saved. A token saved without a date raises nothing.
  token_expiry: {
    topRung: "owner",
    clearWhen: () => [],
  },
  // spend-rate.ts (BOS-2173): a day's spend is over 3 times the usual daily rate. Only the owner can judge whether the
  // spend is expected; one alert per company per UTC day. A plain notice: it has no cause to close on.
  spend_rate: {
    topRung: "owner",
  },
  // review-holds.ts chaseReadyHolds (BOS-2870): a reviewer's hold whose waits are all done, still not released two hours
  // after the holder was first woken. The CEO can release or cancel any hold, so it stops with the CEO; one card per
  // hold, closed by itself (holdClosed) once the hold is released or cancelled.
  review_hold_unreleased: {
    topRung: "ceo",
  },
  // The same, when the CEO is the holder (or nobody is): nobody above the CEO but the owner can release it, so the card
  // starts with the owner and names the hold (BOS-2870). Closed by itself (holdClosed).
  review_hold_unreleased_owner: {
    topRung: "owner",
    startsWithOwner: "the CEO holds it (or nobody does), so there is no CEO card to follow; only the owner is above the CEO",
  },
  // alert-ladder.ts openOwnerCardForCeoBlock (BOS-5088): a failure card (could_not_start, no_serving_source,
  // repeated_failure) would park with a CEO that can't run for a cause that will not clear by itself. One card per
  // company and cause, with Soo's words and next step; closes once that cause is gone. The agent fence and network
  // guard have their own cards, so they never open this one.
  ceo_blocked_owner: {
    topRung: "owner",
    startsWithOwner: "the CEO can't run for a cause that only the owner can fix, so the failure card would otherwise wait unread with the CEO (BOS-5088)",
    groupBy: (c) => (c.companyId && c.ceoBlockedCause ? `ceo-blocked:${c.companyId}:${c.ceoBlockedCause}` : null),
    clearWhen: (c) => (c.companyId && c.ceoBlockedCause ? [{ kind: "ceoStartCauseGone", companyId: c.companyId, cause: c.ceoBlockedCause }] : []),
  },
  // stuck-ledger.ts raiseFault (DR-085, BOS-3245): a deadline in the stuck-work ledger passed with its wait not over. It
  // starts with the rule's fixer, skips the Scrum Master, and climbs once to the CEO, where it stops. One card per fault
  // key; closes by itself (expectationMet, updateWaitGone) as soon as the cause is gone.
  fault: {
    topRung: "ceo",
    groupBy: faultGroup,
    title: faultTitle,
  },
  // The same when the rule says the fault blocks the owner (an urgent ticket): it may reach the owner, through the CEO.
  fault_owner: {
    topRung: "owner",
    groupBy: faultGroup,
    title: faultTitle,
    startsWithOwner: "the stuck-work rule says the fault blocks the owner; it climbs through the CEO on the ladder, so it is one card, not a follow-up notice",
  },
  // A plain raise (the scheduler's add-on notice and any caller that only says where it may go).
  alert: {
    topRung: "ceo",
    title: (_c, n) => `Boss Man has ${n} alert${n === 1 ? "" : "s"} of the same kind`,
  },
  /**
   * feedback.ts raiseFeatureNoTicket, run by the sweep (BOS-595): a feature on the roadmap's Now, Next or
   * In progress with no open ticket, so the work the owner expects is not actually being done. The CEO
   * creates the ticket; the card closes by itself once one is linked (DR-016, BOS-470).
   */
  feature_no_ticket: {
    topRung: "ceo",
  },
  // An alert only the owner can settle (a secret, a sign-off, host access).
  owner: {
    topRung: "owner",
  },
} as const satisfies Record<string, AlertKindRow>;

export type AlertKind = keyof typeof ALERT_KINDS;

export const ALERT_KIND_NAMES = Object.keys(ALERT_KINDS) as AlertKind[];

/**
 * DR-085: the wake a fault card sends, to its fixer and to the CEO. Waiting class. BOS-3363: an update hold holds it like
 * any work wake (it started a new run during a runner update hold on 2 Dec 18:36); it starts after the swap, and the
 * ledger's receipt does not count the wait against it (stuck-ledger.ts receipts).
 */
export const FAULT_REASON = "fault";
/**
 * BOS-3363: the wake of a fault card about an update itself (stuck-ledger.ts "update-wait-overdue"). It passes update
 * holds (wake-classes.ts PASSES_UPDATE_HOLD): the hold is what it reports, so holding it would hide the stall.
 */
export const UPDATE_FAULT_REASON = "update fault";
/** The fault kinds whose wakes pass an update hold: they report on the update the hold waits for. */
const UPDATE_FAULT_KINDS: readonly string[] = ["update-wait-overdue"];
/** The wake reason for a fault card, from its stored context (stuck-ledger.ts FaultContext and grouped members). */
export const faultWakeReason = (context: unknown): typeof FAULT_REASON | typeof UPDATE_FAULT_REASON => {
  const ctx = context as { fault?: { kind?: unknown }; undeliveredWakes?: { members?: Array<{ kind?: unknown }> } } | null;
  const kind = ctx?.fault?.kind;
  if (typeof kind === "string" && UPDATE_FAULT_KINDS.includes(kind)) return UPDATE_FAULT_REASON;
  if (ctx?.undeliveredWakes?.members?.some((m) => typeof m.kind === "string" && UPDATE_FAULT_KINDS.includes(m.kind))) return UPDATE_FAULT_REASON;
  return FAULT_REASON;
};
/**
 * BOS-3369: the wake a host-warning card sends the CEO, instead of the shared "decision" wake. A short reply-lane run
 * (its own slot, never steered into or folded behind a busy run) that passes update holds (wake-classes.ts). On 2 Dec
 * two live warnings, both raised just after an update's swap, started no CEO run through the "decision" wake.
 */
export const HOST_WARNING_REASON = "host warning";
/** DR-085: the CEO's answer that says a fault card was a false alarm; counted in detector_tallies.closed_not_fault. */
export const NOT_A_FAULT = "Not a fault";
/** A stuck-work fault card (DR-085): it starts with a fixer, skips the Scrum Master, and a held wake is not delivered. */
export const isFaultLadder = (l: { kind?: AlertKind } | null | undefined) => l?.kind === "fault" || l?.kind === "fault_owner";

export function isAlertKind(x: unknown): x is AlertKind {
  return typeof x === "string" && Object.prototype.hasOwnProperty.call(ALERT_KINDS, x);
}

/** The row for a kind, or the safe default ("owner" when the raise says only the owner can act). */
export function kindRow(kind: AlertKind | undefined, from: AlertRung | undefined): AlertKindRow {
  if (kind) {
    const row = ALERT_KINDS[kind] as AlertKindRow | undefined;
    if (row) return row;
  }
  return from === "owner" ? ALERT_KINDS.owner : ALERT_KINDS.alert;
}

/** Which rung a raise starts at: the Scrum Master unless its caller says higher. */
export function kindStart(from: AlertRung | undefined): AlertRung {
  return from ?? "scrum_master";
}

/** The highest rung a card of this kind may reach. Never lower than where it starts. */
export function kindCeiling(kind: AlertKind | undefined, from: AlertRung | undefined): AlertRung {
  const start = kindStart(from);
  const top = kindRow(kind, from).topRung;
  return top === "owner" || start === "owner" ? "owner" : top;
}
