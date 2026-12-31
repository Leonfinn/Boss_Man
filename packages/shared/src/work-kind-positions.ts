// BOS-3538: how far the owner can turn down each kind of work outside tickets. One list, beside the kinds themselves
// (work-kinds.ts): the settings API, the scheduler's gate and the Settings page all read it, so a position, its words
// and its effect can't drift apart.
//
// Each kind has positions from the fullest down. The first is the fullest; `default` is what a company with no saved
// choice has, and it is always how Boss Man worked before the switch existed. `store` says where a choice lives: "row"
// is the company's own work_kinds row; "elsewhere" is a switch that was there already, read and written where it is.
//
// `stepDownFor` is the whole decision and touches nothing: a wake reason, what is known about the wake, and the
// company's positions go in; "go ahead" (null) or one named step-down comes out. It works per REASON, not per kind:
// "idle slot" is an agent starting its own ticket and always goes ahead, though "idle agents" is the same kind.
import { WAKE_REASON_KIND, WORK_KIND_ORDER, WORK_KINDS, type WorkKind } from "./work-kinds.js";

export type KindPosition = {
  id: string;
  label: string;
  /** What is given up against the fullest version, in the owner's terms. */
  lose: string;
  /** What still happens at this position. */
  still: string;
};

export type KindSwitch = {
  /** Fullest first. Empty for a kind with no switch. */
  positions: readonly KindPosition[];
  /** The position a company with no saved choice has; null for a kind with no switch. */
  default: string | null;
  /** "row": saved in the company's work_kinds row. "elsewhere": kept in the store the switch had already. "none": no switch. */
  store: "row" | "elsewhere" | "none";
  /** False while the position can be saved but nothing acts on it yet. */
  live: boolean;
  /** Why there is no "Off". */
  noOff?: string;
  /** Why there is no switch at all; the API says it when it refuses a position. */
  noSwitch?: string;
  /** Shown only on a server with more than one company. */
  multiCompanyOnly?: boolean;
};

const FULLEST = "Nothing: this is the fullest version.";

const ALERTS: Pick<KindSwitch, "positions" | "default" | "store" | "live" | "noOff"> = {
  positions: [
    { id: "ceo_first", label: "CEO first", lose: FULLEST, still: "When an update fails or the host or a security scan warns, the CEO is woken to find the cause and start a fix, and you get the card as well." },
    { id: "straight", label: "Straight to me", lose: "No first diagnosis and no fix started by the CEO before you read the alert.", still: "The alert reaches you as a card with every fact Boss Man gathers, and is pushed to your phone as now." },
  ],
  default: "ceo_first",
  store: "row",
  live: true,
  noOff: "No off: these alerts always reach you and your phone. Only the CEO's first step can be turned down.",
};

const none = (noSwitch: string): KindSwitch => ({ positions: [], default: null, store: "none", live: true, noSwitch });

export const WORK_KIND_SWITCHES: Readonly<Record<WorkKind, KindSwitch>> = {
  chat: none("Chat is how you reach the team, so it can't be turned down."),
  colleagues: {
    positions: [
      { id: "wake", label: "Wake them at once", lose: FULLEST, still: "An agent asked something with no ticket named is woken to answer straight away." },
      {
        id: "next_run",
        label: "Pass on at their next run",
        lose: "A question with no ticket may wait hours, until that agent next starts work, so nothing urgent can travel this way.",
        still: "Every message still arrives at the start of the agent's next run, or after 24 hours if they haven't run by then. A message about a ticket, and an answer to a question they asked, still wake them at once.",
      },
    ],
    default: "wake",
    store: "row",
    live: true,
    noOff: "No off: a message between agents is never dropped.",
  },
  idle: {
    positions: [
      { id: "ceo_replans", label: "CEO re-plans", lose: FULLEST, still: "When agents sit idle or nothing can be started, the CEO is woken to re-plan: move work between agents, split or unblock tickets." },
      {
        id: "boss_only",
        label: "Boss Man only",
        lose: "Nobody re-plans when the team sits idle; moving, splitting or unblocking work waits for you.",
        still: "Boss Man starts the next ready ticket when an agent is free, and raises one card when the team has had nothing to start for 2 hours.",
      },
    ],
    default: "ceo_replans",
    store: "row",
    live: false,
    noOff: "No off: you are always told when the team has nothing to start.",
  },
  wiki_upkeep: {
    positions: [
      { id: "after_work", label: "After finished work", lose: FULLEST, still: "The wiki keeper files, cross-links and tidies documents from finished tickets within the hour." },
      { id: "once_a_day", label: "Once a day", lose: "New documents are filed up to a day later.", still: "One run a day files, cross-links and tidies everything finished since the last one." },
      { id: "off", label: "Off", lose: "Documents from finished tickets are no longer filed, cross-linked or tidied, so the wiki slowly gets harder to find things in.", still: "Every page stays, linked from its ticket and found by search." },
    ],
    default: "after_work",
    store: "row",
    live: true,
  },
  manager_cards: {
    positions: [
      { id: "ceo_first", label: "CEO first", lose: FULLEST, still: "The CEO answers the cards it can, corrects wrong ones and follows up your answers; the rest reach you." },
      {
        id: "straight",
        label: "Straight to me",
        lose: "You get every card, including ones the CEO could have answered or corrected, and the CEO no longer follows up your answers.",
        still: "Every card is still raised, and every answer still goes straight to the agent that asked.",
      },
    ],
    default: "ceo_first",
    store: "row",
    live: true,
    noOff: "No off: a card meant for you is always raised. Only the CEO's first step can be turned down.",
  },
  workflow_report: {
    positions: [
      { id: "daily", label: "Up to once a day", lose: FULLEST, still: "An agent writes a review of how the team worked, with the changes it proposes, after every 20 finished tickets (at most once a day), or after 7 days if fewer were finished." },
      { id: "weekly", label: "Weekly", lose: "You get the written review and its proposals at most once a week, however much was finished.", still: "The same review, covering everything since the last one. The scorecard on the Workflow report page carries on as before." },
      {
        id: "scorecard",
        label: "Scorecard only",
        lose: "No written review of why things went wrong, and no proposed changes.",
        still: "Boss Man works out the scorecard on the Workflow report page (counts, times and work sent back) with no agent. You can still start a review yourself: Settings → Team and CEO → Workflow retros → Run a retro now.",
      },
    ],
    default: "daily",
    store: "row",
    live: true,
  },
  old_cards: none("Boss Man checks old cards itself, with no agent, so there is nothing to turn down."),
  stuck_watch: {
    positions: [
      { id: "scrum_master", label: "Scrum Master", lose: FULLEST, still: "Boss Man's checks find stuck work, and the Scrum Master is woken to un-stick it." },
      {
        id: "boss_only",
        label: "Boss Man only",
        lose: "Nobody is woken to un-stick a ticket; the cases that need judgement reach you as a card.",
        still: "Boss Man's checks and its own fixed steps run as before; unassigned work, a run that ended without moving its ticket and a review going round in circles each raise a card.",
      },
    ],
    default: "boss_only",
    store: "elsewhere",
    live: true,
    noOff: "No off here: Boss Man's own checks cost nothing. Record only and Switch off stay on the Watchdog page.",
  },
  merge_line: none("These alerts keep finished work moving through the merge queue, so they can't be turned down."),
  booked_checks: none("An agent booked these checks for its own ticket, so they can't be turned down."),
  engagements: {
    positions: [
      { id: "ceo_first", label: "CEO first", lose: FULLEST, still: "The CEO is woken to answer a request from another company on this server; ones it can't answer come to you." },
      {
        id: "straight",
        label: "Straight to me",
        lose: "The CEO no longer answers requests from other companies for you.",
        still: "Every request and reply reaches you as a card, with buttons to answer it. The CEO is woken only to plan work both sides have agreed, after you take a step yourself, or when you hand a card over.",
      },
    ],
    default: "ceo_first",
    store: "row",
    live: true,
    noOff: "No off: a request from another company always reaches you or the CEO.",
    multiCompanyOnly: true,
  },
  update_alerts: ALERTS,
  plan_at_risk: {
    positions: [
      { id: "ceo_replans", label: "CEO re-plans", lose: FULLEST, still: "When a milestone slips, the CEO is woken to re-plan it." },
      { id: "roadmap_only", label: "Roadmap mark only", lose: "Nobody re-plans when a milestone slips.", still: "The Roadmap marks the milestone “At risk”." },
    ],
    default: "roadmap_only",
    store: "elsewhere",
    live: true,
  },
  security: ALERTS,
  feedback: none("Feedback is set where it is today: who sorts it on the Feedback page, and the GitHub watch in each project's settings."),
  restart: none("This picks up work that a restart cut off, so it can't be turned down."),
  ticket_work: none("Reviews, releases and regular jobs are the team's main work, so they can't be turned down here."),
  meaning_search: {
    positions: [
      { id: "on", label: "On", lose: FULLEST, still: "Search finds pages, tickets and past answers that mean the same as your words, even when they say it differently." },
      { id: "words_only", label: "Word search only", lose: "Search finds only pages that share your words, not ones that say it differently.", still: "Plain word search across the wiki, tickets and past answers, at no cost." },
    ],
    default: "words_only",
    store: "elsewhere",
    live: true,
  },
  second_opinion: {
    positions: [
      { id: "on", label: "On", lose: FULLEST, still: "A second model gives its view on each permission card before it reaches you." },
      { id: "rules_only", label: "Rules only", lose: "No second model's view on permission cards.", still: "Boss Man's own permission rules check every request as now." },
    ],
    default: "rules_only",
    store: "elsewhere",
    live: true,
  },
};

/** What a company has saved in its own row: kind to position id. A missing kind has its default. */
export type SavedPositions = Partial<Record<WorkKind, string>>;

const isKind = (k: string): k is WorkKind => Object.hasOwn(WORK_KINDS, k);

/**
 * Why this kind can't be given this position, or null when it can. The one check behind the API, the import and the
 * read of the saved row.
 */
export function positionRefusal(kind: string, position: string): string | null {
  if (!isKind(kind)) return `There's no kind of work called "${kind}".`;
  const s = WORK_KIND_SWITCHES[kind];
  if (s.store === "none") return s.noSwitch!;
  if (s.positions.some((p) => p.id === position)) return null;
  if (position === "off" && s.noOff) return s.noOff;
  return `"${position}" isn't a choice for ${WORK_KINDS[kind].label}. Choose one of: ${s.positions.map((p) => `${p.id} (${p.label})`).join(", ")}.`;
}

/** The usable part of a saved row: kinds kept in the row, each at a position that exists. Anything else is left out. */
export function savedPositionsOf(value: unknown): SavedPositions {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: SavedPositions = {};
  for (const kind of WORK_KIND_ORDER) {
    const position = (value as Record<string, unknown>)[kind];
    if (WORK_KIND_SWITCHES[kind].store === "row" && typeof position === "string" && positionRefusal(kind, position) === null) out[kind] = position;
  }
  return out;
}

/** The position a row-kept kind is at: the saved one, else the default. */
export const positionOf = (kind: WorkKind, saved: SavedPositions): string | null => saved[kind] ?? WORK_KIND_SWITCHES[kind].default;

/**
 * BOS-5039: the warning shown beside "Straight to me", carrying how many cards the CEO handled in the last 14 days
 * so the owner sees how many more cards they would get.
 */
export function straightWarning(ceoHandled14d: number): string {
  const n = Math.max(0, Math.floor(ceoHandled14d));
  if (n === 0) return "The CEO handled 0 cards in the last 14 days.";
  if (n === 1) return "The CEO handled 1 card in the last 14 days. With “Straight to me”, it would come to you instead.";
  return `The CEO handled ${n} cards in the last 14 days. With “Straight to me”, those would come to you instead.`;
}

/**
 * What happens instead of the wake:
 *   pass_on         the message is kept and read at the start of the agent's next run
 *   once_a_day      the wiki keeper's work is noted for the day's one run
 *   off             nothing; the work isn't done
 *   scorecard_only  no written report; Boss Man's own scorecard carries on
 *   owner_card      the owner gets a card
 */
export type StepDown = "pass_on" | "once_a_day" | "off" | "scorecard_only" | "owner_card";

export type StepDownFacts = {
  /** The wake names a ticket. */
  onTicket: boolean;
  /** Another agent of the same company caused it. False for the owner, and for Boss Man itself. */
  fromColleague: boolean;
  /** The agent being woken asked the sender something, and this is the answer. */
  answersThem: boolean;
  /** The sender said what the owner's card would be, so a card can stand in for the wake. */
  hasOwnerCard: boolean;
  /** It picks up a run that had already started. */
  resumes: boolean;
};

/** Reasons that can be stepped down today. The gate reads the company's row only for these. */
export const STEP_DOWN_REASONS: readonly string[] = [
  "message",
  "nudge",
  "wiki upkeep",
  "retro",
  "engagement",
  "idle engagements",
  "update alert",
  "failed update",
  "host warning",
  "runner update: can't tell",
  "deploy left the server unchanged",
  "live commit not placed",
  "github security",
  "github alerts unreadable",
];

/** Null: the wake goes ahead as it always has. Otherwise the one thing that happens instead. */
export function stepDownFor(reason: string, facts: StepDownFacts, saved: SavedPositions): StepDown | null {
  if (!STEP_DOWN_REASONS.includes(reason) || facts.resumes) return null;
  const kind = WAKE_REASON_KIND[reason];
  const position = kind ? positionOf(kind, saved) : null;
  switch (kind) {
    case "colleagues":
      // A message is only ever held when a colleague sent it, it names no ticket, and nobody is waiting on it as an answer.
      return position === "next_run" && facts.fromColleague && !facts.onTicket && !facts.answersThem ? "pass_on" : null;
    case "wiki_upkeep":
      return position === "once_a_day" ? "once_a_day" : position === "off" ? "off" : null;
    case "workflow_report":
      // Weekly is a matter of when a report is started (retro.ts), so a report that was started goes ahead.
      return position === "scorecard" ? "scorecard_only" : null;
    case "engagements":
      // With no card to put in its place the wake goes ahead: a request is never dropped.
      return position === "straight" && facts.hasOwnerCard ? "owner_card" : null;
    case "update_alerts":
    case "security":
      // Alerts that open a ticket still wake their agent; anything without a card to put in its place goes ahead so no alert is ever dropped.
      return position === "straight" && !facts.onTicket && facts.hasOwnerCard ? "owner_card" : null;
    default:
      return null;
  }
}
