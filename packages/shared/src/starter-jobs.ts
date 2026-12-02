// BOS-3264: the starter regular jobs. When a company hires the role that does a job, Boss Man creates the job's standing
// ticket with its schedule (BOS-3263), and where the job keeps a log, the log's wiki page. The words below say in plain
// terms what each job does; they are taken from the built-in skills and use no company's names.

import type { RecurSchedule } from "./recurrence.js";

/** Which hired role does a job. "senior-dev-or-ceo": the senior developer once one is hired, else the CEO. */
export type StarterJobOwner = "product-manager" | "ceo" | "senior-dev-or-ceo";

export type StarterJobLog = {
  /** The wiki page's title (its address comes from the title and folder). */
  title: string;
  folder: string;
  /** The page's first text: what goes in it and how an entry is added. Entries go under "Log" with the wiki's append. */
  intro: string;
};

export type StarterJob = {
  /** Stable key, kept in the company's record so a job is never made twice, even when its ticket is later closed or deleted. */
  key: "feature-review" | "milestone-review" | "spend-check" | "cock-ups-review";
  title: string;
  owner: StarterJobOwner;
  schedule: RecurSchedule;
  log: StarterJobLog | null;
  /** The ticket text. `{log}` is replaced by a link to the log page when the job has one. */
  body: string;
};

const HOW_IT_RUNS = [
  "How this job runs: Boss Man reopens this ticket by itself at the time above and wakes you. Do the job, then move the ticket to Done. Never cancel it and book no re-check: the next time is already set. If it is still open when the next time comes, that time is skipped.",
].join("\n");

export const STARTER_JOBS: readonly StarterJob[] = [
  {
    key: "feature-review",
    title: "Feature review (every 48 hours)",
    owner: "product-manager",
    schedule: { kind: "hours", every: 48 },
    log: {
      title: "Feature review log",
      folder: "Product",
      intro: "One entry for each feature review, newest first: the time of the review, which tickets were looked at, and each call made (new feature, joined an existing one, no feature, released, split). The next review reads the time of the last entry and looks only at what was created or finished since.\n\n## Log\n",
    },
    body: [
      "What this job does: every 48 hours, check that every piece of work is either part of a feature or deliberately has none, and that every feature's status is true.",
      "",
      "1. Open {log} and read the time of the last review. Look only at tickets created or finished since then.",
      "2. For each of them decide: does the work deserve a feature of its own, belong to an existing one, or have none? Search the existing features first and never create a near-duplicate. A feature is something users will see; fixes and internal clean-ups are plain tasks.",
      "3. Check every open feature. Release what is live, move leftover tickets off it, split a feature that is only partly live, and keep the roadmap and the public portal true.",
      "4. Add one entry to the log: the time of this review and the calls made.",
      "5. Move this ticket to Done.",
      "",
      "The built-in skills pm-align-work-to-features and pm-roadmap-and-portal hold the details.",
      "",
      HOW_IT_RUNS,
    ].join("\n"),
  },
  {
    key: "milestone-review",
    title: "Milestone review (every 72 hours)",
    owner: "product-manager",
    schedule: { kind: "hours", every: 72 },
    log: null,
    body: [
      "What this job does: every 72 hours, check that each milestone's date is still honest.",
      "",
      "1. List the milestones and read each one's open tickets, their sizes and what must still happen after merge (going live, checks).",
      "2. A milestone's date means the work is built and live, not just merged. If the dates show it will be late, say so on the milestone's tickets and tell the CEO the reason and a proposed fix: cut scope, move the date or reorder the work.",
      "3. Moving a date or cutting scope the owner set is the owner's decision: raise it as a decision with your recommendation.",
      "4. Move tickets that no longer belong out of the milestone, with a reason, and put in work it needs that is missing.",
      "5. Mark a milestone done only when its work is live.",
      "6. Move this ticket to Done.",
      "",
      "The built-in skill pm-milestones holds the details.",
      "",
      HOW_IT_RUNS,
    ].join("\n"),
  },
  {
    key: "spend-check",
    title: "Monthly spend check",
    owner: "ceo",
    schedule: { kind: "monthly", day: 1, time: "09:00" },
    log: null,
    body: [
      "What this job does: once a month, look at what the company spent and say plainly whether it is where the owner expects.",
      "",
      "1. Read last month's spend: the total, and which agents and projects it went to. Compare it with the month before and with any monthly cap set.",
      "2. Find anything that grew a lot or has no clear return: an agent that ran far more than its work needed, a model that costs more than the job needs, a runaway loop.",
      "3. Fix what is yours to fix (a cheaper model for routine work, a clearer ticket that stops repeated runs). Propose model changes as the usual owner decision.",
      "4. Write the owner a short note on this ticket: last month's total, the biggest cause of change, and anything you changed or suggest. Say plainly when nothing needs their attention. Quote only figures you read from the company's spend pages.",
      "5. Move this ticket to Done.",
      "",
      HOW_IT_RUNS,
    ].join("\n"),
  },
  {
    key: "cock-ups-review",
    title: "Weekly cock-ups review",
    owner: "senior-dev-or-ceo",
    schedule: { kind: "weekly", weekday: 1, time: "09:00" },
    log: {
      title: "Cock-ups log",
      folder: "Engineering",
      intro: "Every time the owner had to step in to rescue or correct something, whoever noticed adds one entry here, newest first: the date, what went wrong, what it cost the owner, the cause, and the fix or rule that stops it happening again. A weekly review reads the new entries and turns repeated causes into a rule, a check or an instruction change.\n\n## Log\n",
    },
    body: [
      "What this job does: once a week, read the new entries in {log}, find what keeps going wrong and fix the cause so the owner is not needed for it again.",
      "",
      "1. Read the entries added since the last review. Everyone on the team adds an entry each time the owner had to step in; if you know of an incident with no entry, add it.",
      "2. Group them by cause. A cause seen twice, or one that cost the owner real time or money once, needs a fix that lasts: a rule, a check, a clearer instruction or a ticket for a code fix. A reminder to be more careful is not a fix.",
      "3. Make the fixes that are yours to make and create tickets, with the criteria, for the rest. Instruction and rule changes go to the owner as the usual decision.",
      "4. Write on the review's entry in the log which entries it covered and what was done about each.",
      "5. Move this ticket to Done.",
      "",
      HOW_IT_RUNS,
    ].join("\n"),
  },
];

export const starterJob = (key: StarterJob["key"]): StarterJob => STARTER_JOBS.find((j) => j.key === key)!;
