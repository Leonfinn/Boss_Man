// BOS-5074: one answer to "can this start, and if not, why?". Every hold a task or a company's agents can wait on has
// one code and one set of words here (Soo's page engineering/copy/bos-5074-words-for-a-task-that-hasnt-started): a
// short form for the Board card, a full form for the task page and the red bar, and a button where one makes sense.
// The table is total, so a hold added without words fails the typecheck.

import { inHandStartsWhenFull, inHandStartsWhenShort, type InHandHoldDetail } from "./work-in-hand.js";

export const START_HOLD_CODES = [
  // The owner must act (red).
  "account",
  "funding",
  "google_signin",
  "runner",
  "claude_code",
  "fence",
  "guard",
  "all_paused",
  "company_paused",
  "agent_paused",
  "budget",
  "project_cap",
  "ticket_cap",
  "plan",
  // It starts by itself (grey, no button), with a red variant where noted.
  "starting",
  "unproven",
  "update",
  "wrapup",
  "quiet_hours",
  "working_hours",
  "slots_agent",
  "next_up",
  "wip_agent",
  "hand_agent",
  "slots_company",
  "slots_all",
  "slots_background",
  "wip_company",
  "hand_company",
  "queue",
  "blocked",
  "quota",
  "used_up",
  "share",
  "budget_check",
  // No match: a stored reason not in the list, or nothing queued and nothing holding it.
  "unknown_reason",
  "no_start",
] as const;

export type StartHoldCode = (typeof START_HOLD_CODES)[number];

/** act: the owner must do something; wait: it starts by itself; starting: the run is about to begin. */
export type StartHoldTone = "act" | "wait" | "starting";

/** Variants Soo's words give for the same hold code. */
export type StartHoldVariant = "stopped" | "stale" | "firm" | "ownerQueue" | "ownerQueueBoth" | "question" | "reset" | "noReset" | "gaveUp" | "installing" | "waiting" | "manual" | "manualRestart" | "restartRunner";

export type StartHold = {
  code: StartHoldCode;
  /** The assignee's display name for a task ("CEO" reads as "the CEO"); null for a company-wide hold. */
  agentName?: string | null;
  /** The agent this hold is about, when it is not the whole company. */
  agentId?: string | null;
  companyName?: string | null;
  projectName?: string | null;
  /** An open owner card that answers this choice, so the button opens it. */
  cardId?: string | null;
  /** The stored reason text for an unknown hold. */
  reason?: string | null;
  /** Optional ending after which the wait ends, already written by the server in UTC (e.g. ", at 07:00 UTC"). */
  until?: string | null;
  /** False when only a worker is blocked and the fix is on the Agents page. */
  ceoBlocked?: boolean;
  /** True when only this worker is blocked, not the CEO. */
  workerOnly?: boolean;
  variant?: StartHoldVariant | null;
  /** BOS-5077: a missing Claude Code install's facts, so its row can use the same shared answer. */
  kind?: string | null;
  attempt?: number | null;
  nextTryAt?: string | null;
  installing?: boolean | null;
  /** BOS-4468: live work-in-hand detail for `hand_agent` and `hand_company`, so cards and task pages show "Starts when…". */
  inHand?: InHandHoldDetail | null;
  /** BOS-5077: true when some agents in the company run on another program, for the red bar's second form. */
  otherPrograms?: boolean | null;
};

export type StartHoldLink = { companyId: string };

type Words = {
  tone: StartHoldTone;
  /** Board card: one line. */
  short: string;
  /** Task page: the full sentence. */
  full: string;
  /** Button label; absent means no button. */
  button?: string | ((h: StartHold) => string);
  /** Where the button goes; absent means no link button. */
  href?: (h: StartHold, c: StartHoldLink) => string;
  /** A button that does the fix on the spot (resume company, retry the Claude Code install) instead of opening a link. */
  action?: "resume_company" | "retry_pack";
  /** The red bar's own words (it is not about one task, so it never uses the full form). */
  bar?: { heading: string | ((h: StartHold) => string); text?: string | ((h: StartHold) => string); button?: string; action?: "resume_company" | "retry_pack" };
  /** The Dashboard Right now usage line when this hold stops every agent (Soo's section I). */
  usage?: { state: string; text: string; pill: string; linkText?: string | ((h: StartHold) => string); href?: (h: StartHold, c: StartHoldLink) => string };
  variants?: Partial<Record<StartHoldVariant, Partial<Words>>>;
};

const settings = (page: string) => (h: StartHold, c: StartHoldLink) => `#/settings/${c.companyId}/${page}`;
const runnerPage = (h: StartHold, c: StartHoldLink) => `#/settings/${c.companyId}/runner`;

export const START_HOLD_WORDS: Record<StartHoldCode, Words> = {
  account: {
    tone: "act",
    short: "Not started: no account",
    full: "{who} can't start this yet: there is no working account to pay for the work.",
    button: (h) => (h.workerOnly && h.ceoBlocked === false ? `Open ${holdWho(h.agentName)}` : "Connect an account"),
    href: (h) => (h.workerOnly && h.ceoBlocked === false ? (h.agentId ? `#/agents/${h.agentId}` : "#/agents") : "#/setup"),
  },
  funding: {
    tone: "act",
    short: "Not started: no account",
    full: "{who} can't start this yet: no account is chosen to pay for the work.",
    button: "Choose an account",
    href: () => "#/setup",
  },
  google_signin: {
    tone: "act",
    short: "Not started: Google sign-in needed",
    full: "{who} can't start this yet: Google needs you to sign in.",
    button: "Open Funding",
    href: settings("funding"),
  },
  runner: {
    tone: "act",
    short: "Not started: runner is off",
    full: "{who} can't start this yet: the runner, where agents work, isn't connected.",
    button: "Open the runner page",
    href: runnerPage,
  },
  claude_code: {
    tone: "wait",
    short: "Waiting for Claude Code",
    full: "{who} can't start this yet: Claude Code, the program {who} runs on, isn't installed. {reason} Boss Man tries again {next}. This starts by itself once it is installed.",
    button: "Try again now",
    action: "retry_pack",
    variants: {
      installing: {
        tone: "wait",
        short: "Installing Claude Code",
        full: "Boss Man is installing Claude Code, the program {who} runs on. This can take up to 15 minutes. This starts by itself afterwards.",
        button: undefined,
        action: undefined,
      },
      waiting: {
        tone: "wait",
        short: "Waiting for Claude Code",
        full: "{who} can't start this yet: Claude Code, the program {who} runs on, isn't ready. {reason} This starts by itself once it is ready. If nothing changes in a few minutes, press Try again.",
        button: "Try again",
        action: "retry_pack",
      },
      gaveUp: {
        tone: "act",
        short: "Not started: Claude Code missing",
        full: "{who} can't start this yet: Claude Code, the program {who} runs on, isn't installed. {reason} {triedSentence}Press Try again. {installerHint}This starts by itself once it is installed.",
        button: "Try again",
        action: "retry_pack",
        bar: {
          heading: (h) => (h.otherPrograms ? "Some of your agents can't start yet." : "Your agents can't start yet."),
          text: (h) => (h.otherPrograms ? " Claude Code, the program they run on, isn't installed. Agents on other programs carry on." : " Claude Code, the program they run on, isn't installed."),
          button: "Try again",
          action: "retry_pack",
        },
      },
      manual: {
        tone: "act",
        short: "Not started: Claude Code missing",
        full: "{who} can't start this yet: Claude Code, the program {who} runs on, isn't installed, and Boss Man can't install it by itself on this setup. On the machine the runner is on, run `docker compose up --no-deps claude-pack` in the folder that holds docker-compose.yml. When it says \"is ready\", this starts by itself. If it says \"install did not finish\", check that the machine can reach the internet, then run it again.",
        button: undefined,
        action: undefined,
        bar: {
          heading: (h) => (h.otherPrograms ? "Some of your agents can't start yet." : "Your agents can't start yet."),
          text: (h) => ` Claude Code, the program they run on, isn't installed. On the machine the runner is on, run \`docker compose up --no-deps claude-pack\` in the folder that holds docker-compose.yml.${h.otherPrograms ? " Agents on other programs carry on." : ""}`,
          button: undefined,
        },
      },
      manualRestart: {
        tone: "act",
        short: "Not started: Claude Code missing",
        full: "{who} can't start this yet: Claude Code, the program {who} runs on, isn't installed, and Boss Man can't install it by itself on this setup. On the machine the runner is on, run `docker compose up --no-deps claude-pack` in the folder that holds docker-compose.yml. When it says \"is ready\", restart the runner's container. This then starts by itself. If it says \"install did not finish\", check that the machine can reach the internet, then run it again.",
        button: undefined,
        action: undefined,
        bar: {
          heading: (h) => (h.otherPrograms ? "Some of your agents can't start yet." : "Your agents can't start yet."),
          text: (h) => ` Claude Code, the program they run on, isn't installed. On the machine the runner is on, run \`docker compose up --no-deps claude-pack\` in the folder that holds docker-compose.yml. Then restart the runner's container.${h.otherPrograms ? " Agents on other programs carry on." : ""}`,
          button: undefined,
        },
      },
      restartRunner: {
        tone: "act",
        short: "Not started: runner needs a restart",
        full: "{who} can't start this yet: Claude Code, the program {who} runs on, is installed, but the runner, where agents work, has to restart before it can use it. Press Restart on the runner page. This then starts by itself.",
        button: "Open the runner page",
        href: runnerPage,
        action: undefined,
        bar: {
          heading: (h) => (h.otherPrograms ? "Some of your agents can't start yet." : "Your agents can't start yet."),
          text: (h) => ` Claude Code is installed, but the runner has to restart before they can use it. Press Restart on the runner page.${h.otherPrograms ? " Agents on other programs carry on." : ""}`,
          button: "Open the runner page",
          action: undefined,
        },
      },
    },
  },
  fence: {
    tone: "act",
    short: "Not started: your choice needed",
    full: "{who} can't start this yet: the agent fence, the lock that keeps each agent to its own files, isn't working on this machine. Choose whether agents may work without it.",
    button: "Choose",
    href: (h, c) => (h.cardId ? `#/decisions/${h.cardId}` : runnerPage(h, c)),
    bar: { heading: "Your agents can't start yet.", text: " The agent fence, the lock that keeps each agent to its own files, isn't working on this machine. Nothing starts until you choose what to do.", button: "Choose" },
    usage: { state: "No agent can start yet", text: "First, choose how agents may work on this machine.", pill: "Can't start yet", linkText: (h) => (h.cardId ? "Decisions" : "Runner settings") },
    variants: {
      stopped: {
        tone: "act",
        short: "Not started: agents are stopped",
        full: "{who} can't start this yet: you chose to keep agents stopped on this machine.",
        button: "Change this",
        href: runnerPage,
        bar: { heading: "Your agents are stopped, as you chose.", text: " The agent fence isn't working on this machine.", button: "Change this" },
        usage: { state: "Agents are stopped, as you chose", text: "You can change this in the runner settings.", pill: "Agents stopped", linkText: "Runner settings" },
      },
    },
  },
  guard: {
    tone: "act",
    short: "Not started: your choice needed",
    full: "{who} can't start this yet: the network guard, which keeps agents off your home network, isn't working on this machine. Choose whether agents may work without it.",
    button: "Choose",
    href: (h, c) => (h.cardId ? `#/decisions/${h.cardId}` : runnerPage(h, c)),
    bar: { heading: "Your agents can't start yet.", text: " The network guard, which keeps agents off your home network, isn't working on this machine. Nothing starts until you choose what to do.", button: "Choose" },
    usage: { state: "No agent can start yet", text: "First, choose how agents may work on this machine.", pill: "Can't start yet", linkText: (h) => (h.cardId ? "Decisions" : "Runner settings") },
    variants: {
      stopped: {
        tone: "act",
        short: "Not started: agents are stopped",
        full: "{who} can't start this yet: you chose to keep agents stopped on this machine.",
        button: "Change this",
        href: runnerPage,
        bar: { heading: "Your agents are stopped, as you chose.", text: " The network guard isn't working on this machine.", button: "Change this" },
        usage: { state: "Agents are stopped, as you chose", text: "You can change this in the runner settings.", pill: "Agents stopped", linkText: "Runner settings" },
      },
    },
  },
  all_paused: {
    tone: "act",
    short: "Not started: all work stopped",
    full: "You stopped all work, so nothing new starts in any company. Press Resume at the top of the page.",
  },
  company_paused: {
    tone: "act",
    short: "Not started: company paused",
    full: "{company} is paused, so nothing new starts.",
    button: "Resume",
    action: "resume_company",
    bar: { heading: "{company} is paused", text: ", so nothing new starts.", button: "Resume", action: "resume_company" },
  },
  agent_paused: {
    tone: "act",
    short: "Not started: {who} is paused",
    full: "{who} is paused, so this waits. Press Start next to their name on the Agents page.",
    button: (h) => `Open ${holdWho(h.agentName)}`,
    href: (h, c) => (h.agentId ? `#/agents/${h.agentId}` : "#/agents"),
  },
  budget: {
    tone: "act",
    short: "Not started: spending limit reached",
    full: "A spending limit has been reached. This starts when you raise it.",
    button: "Open Funding",
    href: settings("funding"),
    variants: {
      reset: {
        full: "A spending limit has been reached. This starts when you raise it, or when it resets{until}.",
      },
    },
  },
  project_cap: {
    tone: "act",
    short: "Not started: monthly cap reached",
    full: "{project} has reached its monthly spending cap. This starts next month, or when you raise the cap.",
    button: "Open Projects",
    href: () => "#/projects",
  },
  ticket_cap: {
    tone: "act",
    short: "Not started: task's cost cap reached",
    full: "This task has reached its cost cap. It starts when you raise the cap for tasks in {project}.",
    button: "Open Projects",
    href: () => "#/projects",
  },
  plan: {
    tone: "act",
    short: "Not started: plan needs approval",
    full: "{who} has written a plan for this task. Work starts when the plan is approved.",
    button: "Open Decisions",
    href: () => "#/decisions",
  },
  starting: {
    tone: "starting",
    short: "Starting soon",
    full: "{who} has this and will start in a moment.",
  },
  unproven: {
    tone: "wait",
    short: "Checking this machine",
    full: "Boss Man is checking that agents can work safely on this machine. This starts when the check passes.",
    variants: {
      stale: {
        tone: "act",
        short: "Not started: safety check failed",
        full: "Boss Man can't confirm that agents can work safely on this machine, so this hasn't started.",
        button: "Open the runner page",
        href: runnerPage,
        bar: { heading: "Your agents can't start yet.", text: " Boss Man can't confirm that agents can work safely on this machine.", button: "Open the runner page" },
        usage: { state: "No agent can start yet", text: "Boss Man can't confirm that agents can work safely on this machine.", pill: "Can't start yet", linkText: "Runner settings" },
      },
    },
  },
  update: {
    tone: "wait",
    short: "Waiting for an update",
    full: "Boss Man is being updated. This starts when the update is done.",
  },
  wrapup: {
    tone: "wait",
    short: "Waiting for an update",
    full: "Agents are finishing their work before an update. This starts when the update is done.",
  },
  quiet_hours: {
    tone: "wait",
    short: "Waiting: quiet hours",
    full: "It is your quiet hours, so this waits. It starts when they end{until}.",
  },
  working_hours: {
    tone: "wait",
    short: "Waiting: outside working hours",
    full: "This is outside {who}'s working hours. It starts when they begin{until}.",
  },
  slots_agent: {
    tone: "wait",
    short: "Waiting for {who}",
    full: "{who} is on another task and starts this one afterwards.",
  },
  next_up: {
    tone: "wait",
    short: "Next up for {who}",
    full: "{who} starts this after the task they are on now.",
  },
  wip_agent: {
    tone: "wait",
    short: "Waiting for {who}",
    full: "{who} already has as many tasks in progress as you allow. This starts when one of them finishes.",
  },
  hand_agent: {
    tone: "wait",
    short: "Waiting for {who}",
    full: "{who} already has as many started but unfinished tasks as you allow. This starts by itself when enough of them are merged, done or cancelled.",
  },
  slots_company: {
    tone: "wait",
    short: "Waiting for a free place",
    full: "Other agents are working. This starts when one of them finishes.",
  },
  slots_all: {
    tone: "wait",
    short: "Waiting for a free place",
    full: "Other agents are working. This starts when one of them finishes.",
  },
  slots_background: {
    tone: "wait",
    short: "Waiting for a free place",
    full: "Other agents are working. This starts when one of them finishes.",
  },
  wip_company: {
    tone: "wait",
    short: "Waiting for a free place",
    full: "{company} already has as many tasks in progress as you allow. This starts when one of them finishes.",
  },
  hand_company: {
    tone: "wait",
    short: "Waiting for a free place",
    full: "{company} already has as many started but unfinished tasks as you allow, apart from any places kept for urgent work. This starts by itself when enough of them are merged, done or cancelled.",
  },
  queue: {
    tone: "wait",
    short: "Waiting: queue is long",
    full: "Finished work is still waiting to be checked. This starts when that queue is shorter.",
    variants: {
      ownerQueue: {
        tone: "act",
        short: "Waiting: items need you",
        full: "You set new tasks to wait while this many items need your answer. This starts when fewer are waiting.",
        button: "Open Decisions",
        href: () => "#/decisions",
      },
      ownerQueueBoth: {
        tone: "act",
        short: "Waiting: items need you",
        full: "New tasks wait because items need your answer and finished work is still waiting to be checked. This starts when both queues are shorter.",
        button: "Open Decisions",
        href: () => "#/decisions",
      },
    },
  },
  blocked: {
    tone: "wait",
    short: "Waiting on something else",
    full: "This can't start until what it waits on is finished.",
    variants: {
      question: {
        tone: "act",
        short: "Not started: your answer needed",
        full: "This can't start until you answer a question.",
        button: "Open Decisions",
        href: () => "#/decisions",
      },
    },
  },
  quota: {
    tone: "wait",
    short: "Waiting: usage limit reached",
    full: "The account that pays for {who} has little or no usage left for now. This starts when it resets{until}.",
  },
  used_up: {
    tone: "wait",
    short: "Waiting: usage limit reached",
    full: "The account that pays for {who} has little or no usage left for now. This starts when it resets{until}.",
    variants: {
      noReset: {
        full: "The account that pays for {who} has little or no usage left for now. Boss Man tries again{until}.",
      },
    },
  },
  share: {
    tone: "wait",
    short: "Waiting: usage limit reached",
    full: "{company} has used its share of the account that pays for {who}. This starts when there is room again{until}.",
    variants: {
      firm: {
        tone: "act",
        short: "Not started: no share of the account",
        full: "{company} has no share of the account that pays for {who}, so this can't start.",
        button: "Open Funding",
        href: settings("funding"),
      },
    },
  },
  budget_check: {
    tone: "starting",
    short: "Starting soon",
    full: "Boss Man couldn't check the budget. It tries again within a minute or so.",
  },
  unknown_reason: {
    tone: "wait",
    short: "Not started yet",
    full: "This hasn't started yet. Boss Man's record says: {reason}.",
  },
  no_start: {
    tone: "wait",
    short: "Not started",
    full: "This hasn't started, and nothing is set to start it. Send {who} a message on this task to start it.",
  },
};

/** "the CEO" for the CEO, else the agent's own name; capitalised at the start of a sentence. */
export function holdWho(agentName: string | null | undefined, sentenceStart = false): string {
  const name = !agentName ? "the assignee" : agentName === "CEO" ? "the CEO" : agentName;
  return sentenceStart ? name.charAt(0).toUpperCase() + name.slice(1) : name;
}

type ResolvedInput = Pick<StartHold, "code" | "variant"> & Partial<Pick<StartHold, "installing" | "nextTryAt">>;

/** A running install wins over an old gave-up record; no recorded next try means the waiting words (not "in less than a minute"). */
function effectiveVariant(hold: ResolvedInput): StartHoldVariant | null | undefined {
  if (hold.code !== "claude_code") return hold.variant;
  if (hold.installing === true) return "installing";
  if (hold.variant) return hold.variant;
  if (!hold.nextTryAt) return "waiting";
  return null;
}

function resolved(hold: ResolvedInput): Words {
  const base = START_HOLD_WORDS[hold.code];
  const variant = effectiveVariant(hold);
  const v = variant ? base.variants?.[variant] : undefined;
  return v ? { ...base, ...v } : base;
}

type HoldFields = Pick<StartHold, "agentName" | "agentId" | "companyName" | "projectName" | "cardId" | "reason" | "until" | "ceoBlocked" | "workerOnly" | "kind" | "attempt" | "nextTryAt" | "installing" | "otherPrograms" | "inHand">;
type HoldSourced = Pick<StartHold, "code" | "variant"> & HoldFields;

/** Soo's plain one-sentence reason per kind of failed Claude Code install (section H of the BOS-5074 words page). */
export const CLAUDE_PACK_REASONS: Record<string, string> = {
  installer: "The installer couldn't start.",
  timeout: "The install didn't finish in 15 minutes. A slow internet connection can cause this.",
  network: "The download failed. Check that this machine can reach the internet.",
  memory: "The install ran out of memory.",
  canary: "It was installed, but didn't pass Boss Man's check.",
  version: "The version installed wasn't the one Boss Man expected.",
  error: "The install stopped with an error.",
};

/** The owner-facing sentence for a failed install kind; an unknown kind falls back to a sentence from the raw reason, or nothing. */
export function claudePackFaultSentence(kind: string | null | undefined, reason?: string | null): string {
  const known = kind ? CLAUDE_PACK_REASONS[kind] : undefined;
  if (known) return known;
  const raw = (reason ?? "").trim();
  if (!raw) return "";
  const sentence = `${raw.charAt(0).toUpperCase()}${raw.slice(1)}`;
  return /[.!?]$/.test(sentence) ? sentence : `${sentence}.`;
}

/** Soo's {next}: "in 5 minutes", "in 1 minute" or "in less than a minute"; null when no next try is recorded. */
export function nextTryWords(nextTryAt: string | null | undefined, nowMs = Date.now()): string | null {
  if (!nextTryAt) return null;
  const ms = Date.parse(nextTryAt) - nowMs;
  if (Number.isNaN(ms)) return null;
  if (ms < 60_000) return "in less than a minute";
  const minutes = Math.round(ms / 60_000);
  return minutes <= 1 ? "in 1 minute" : `in ${minutes} minutes`;
}

function fill(template: string, hold: HoldFields & { code?: StartHoldCode; variant?: StartHoldVariant | null }, who?: string, nowMs?: number): string {
  const atStart = template.startsWith("{who}");
  const baseWho = who ?? holdWho(hold.agentName);
  let whoUsed = false;
  const company = hold.companyName?.trim() || "The company";
  const project = hold.projectName?.trim() || "this project";
  const isClaudeCode = hold.code === "claude_code";
  const reason = isClaudeCode ? claudePackFaultSentence(hold.kind, hold.reason) : (hold.reason?.trim() || "no reason recorded");
  const attempt = typeof hold.attempt === "number" && hold.attempt >= 2 ? hold.attempt : null;
  const triedSentence = isClaudeCode && attempt ? `Boss Man tried ${attempt} times and has stopped. ` : "";
  const installerHint = isClaudeCode && hold.variant === "gaveUp" && hold.kind === "installer" ? "If that fails too, look for a Boss Man update in Settings → Server and runner → Updates. " : "";
  const lead = template.startsWith(" ") ? " " : "";
  const trail = template.endsWith(" ") ? " " : "";
  const filled = template
    .replace(/\{who\}/g, () => {
      if (!whoUsed) {
        whoUsed = true;
        return atStart ? baseWho.charAt(0).toUpperCase() + baseWho.slice(1) : baseWho;
      }
      return baseWho;
    })
    .replace(/\{company\}/g, company)
    .replace(/\{project\}/g, project)
    .replace(/\{reason\}/g, reason)
    .replace(/\{until\}/g, hold.until ?? "")
    .replace(/\{next\}/g, nextTryWords(hold.nextTryAt, nowMs) ?? "")
    .replace(/\{triedSentence\}/g, triedSentence)
    .replace(/\{installerHint\}/g, installerHint);
  return lead + filled.replace(/[ \t]{2,}/g, " ").trim() + trail;
}

export function startHoldShort(hold: Pick<HoldSourced, "code" | "variant"> & HoldFields, nowMs?: number): string {
  if ((hold.code === "hand_agent" || hold.code === "hand_company") && hold.inHand) {
    const agent = holdWho(hold.agentName ?? (hold.inHand.full === "agent" ? hold.inHand.who : hold.inHand.alsoAgent?.who));
    const company = hold.companyName?.trim() || (hold.inHand.full === "company" ? hold.inHand.who : hold.inHand.alsoCompany?.who) || null;
    return inHandStartsWhenShort({
      ...hold.inHand,
      who: hold.inHand.full === "agent" ? agent : company,
      ...(hold.inHand.alsoAgent ? { alsoAgent: { ...hold.inHand.alsoAgent, who: agent } } : {}),
      ...(hold.inHand.alsoCompany ? { alsoCompany: { ...hold.inHand.alsoCompany, who: company } } : {}),
    });
  }
  return fill(resolved(hold).short, hold, undefined, nowMs);
}

export function startHoldFull(hold: Pick<HoldSourced, "code" | "variant"> & HoldFields, who?: string, nowMs?: number): string {
  if ((hold.code === "hand_agent" || hold.code === "hand_company") && hold.inHand) {
    const agent = who ?? holdWho(hold.agentName ?? (hold.inHand.full === "agent" ? hold.inHand.who : hold.inHand.alsoAgent?.who));
    const company = hold.companyName?.trim() || (hold.inHand.full === "company" ? hold.inHand.who : hold.inHand.alsoCompany?.who) || null;
    return inHandStartsWhenFull({
      ...hold.inHand,
      who: hold.inHand.full === "agent" ? agent : company,
      ...(hold.inHand.alsoAgent ? { alsoAgent: { ...hold.inHand.alsoAgent, who: agent } } : {}),
      ...(hold.inHand.alsoCompany ? { alsoCompany: { ...hold.inHand.alsoCompany, who: company } } : {}),
    });
  }
  return fill(resolved(hold).full, hold, who, nowMs);
}

export function startHoldButton(hold: Pick<HoldSourced, "code" | "variant"> & HoldFields, nowMs?: number): string | null {
  const b = resolved(hold).button;
  if (!b) return null;
  return typeof b === "function" ? fill(b(hold as StartHold), hold, undefined, nowMs) : fill(b, hold, undefined, nowMs);
}

export function startHoldAction(hold: Pick<StartHold, "code" | "variant">): "resume_company" | "retry_pack" | undefined {
  return resolved(hold).action;
}

export function startHoldHref(hold: Pick<HoldSourced, "code" | "variant"> & HoldFields, companyId: string): string | null {
  const href = resolved(hold).href;
  return href ? href(hold as StartHold, { companyId }) : null;
}

export function startHoldTone(hold: Pick<StartHold, "code" | "variant"> | StartHoldCode): StartHoldTone {
  const h = typeof hold === "string" ? { code: hold, variant: null } : hold;
  return resolved(h).tone;
}

export const isActHold = (hold: Pick<StartHold, "code" | "variant"> | StartHoldCode): boolean => startHoldTone(hold) === "act";

/** The red bar's words for one hold, or null when the bar says nothing for it (all work stopped has its own banner). */
export function startHoldBar(hold: Pick<HoldSourced, "code" | "variant"> & HoldFields, companyId: string, nowMs?: number): { heading: string; text?: string; button?: string; href?: string; action?: "resume_company" | "retry_pack" } | null {
  const w = resolved(hold);
  if (!w.bar) return null;
  const heading = typeof w.bar.heading === "function" ? fill(w.bar.heading(hold as StartHold), hold, undefined, nowMs) : fill(w.bar.heading, hold, undefined, nowMs);
  const text = w.bar.text ? (typeof w.bar.text === "function" ? fill(w.bar.text(hold as StartHold), hold, undefined, nowMs) : fill(w.bar.text, hold, undefined, nowMs)) : undefined;
  return { heading, text, button: w.bar.button, href: w.href ? w.href(hold as StartHold, { companyId }) : undefined, action: w.bar.action };
}

/** The Dashboard Right now usage line for a hold that stops every agent, or null when section I gives none. */
export function startHoldUsage(hold: StartHold, companyId: string): { state: string; text: string; pill: string; href: string; linkText: string } | null {
  const w = resolved(hold);
  const u = w.usage;
  if (!u) return null;
  const href = (u.href ?? w.href)?.(hold, { companyId });
  const linkText = typeof u.linkText === "function" ? u.linkText(hold) : u.linkText;
  if (!href || !linkText) return null;
  return { state: fill(u.state, hold), text: fill(u.text, hold), pill: u.pill, href, linkText };
}

/** Soo's section J: what one company's Resume button says under itself when the request fails. */
export function resumeFailWords(companyName: string | null | undefined, status: number, code?: string | null): string {
  const raw = companyName?.trim();
  const company = raw || "this company";
  const Company = company.charAt(0).toUpperCase() + company.slice(1);
  if (status === 0 || status === 502 || status === 503 || status === 504) return `Boss Man didn't answer, so ${company} may still be paused. Wait a few seconds, then press Resume again.`;
  if (status === 401) return "You have been signed out. Sign in, then press Resume again.";
  if (status === 409 && code === "in_progress") return `${Company} is being deleted right now, so it can't be resumed.`;
  if (status === 404) return `${Company} no longer exists. Reload the page.`;
  return `Something went wrong, so ${company} may still be paused. Wait a few seconds, then press Resume again.`;
}

export type StartPromiseBlock = { items?: Array<{ id: string }>; holds?: StartHold[]; noFunding?: string[]; ceoBlocked?: boolean; companyId?: string };

/** The wizard's tick and the Board's new-task form (section C of Soo's page). */
export function startPromise(input: { block: StartPromiseBlock | null; assigneeId: string; assigneeName: string; companyName: string; companyId: string; mode: "wizard" | "board" }): { text: string; link?: { href: string; label: string }; hold?: StartHold } | null {
  const { block, assigneeId, assigneeName, companyName, mode } = input;
  const who = assigneeName === "CEO" ? "the CEO" : assigneeName;
  const capWho = who.charAt(0).toUpperCase() + who.slice(1);
  const say = (they: string, plain: string) => (mode === "wizard" ? `Give it to ${who}. ${they}` : `${capWho} ${plain}`);
  if (!block) return mode === "wizard" ? { text: `Give it to ${who}.` } : null;
  const holds = (block.holds ?? []).filter((h) => !h.agentId || h.agentId === assigneeId);
  const items = block.items ?? [];
  const legacy = !Array.isArray(block.holds);
  const noAccount = holds.some((h) => h.code === "account" || h.code === "funding") || (legacy ? items.some((i) => i.id === "claude" || i.id === "funding") : (block.noFunding ?? []).includes(assigneeId));
  const noRunner = holds.some((h) => h.code === "runner") || (legacy && items.some((i) => i.id === "runner"));
  const choice = holds.find((h) => (h.code === "fence" || h.code === "guard") && h.variant !== "stopped");
  const stopped = holds.find((h) => (h.code === "fence" || h.code === "guard") && h.variant === "stopped");
  const allPaused = holds.some((h) => h.code === "all_paused");
  const companyPaused = holds.some((h) => h.code === "company_paused");
  const agentPaused = holds.some((h) => h.code === "agent_paused");
  const claude = holds.find((h) => h.code === "claude_code");
  const others = holds.filter((h) => !["account", "funding", "runner", "claude_code", "fence", "guard", "all_paused", "company_paused", "agent_paused"].includes(h.code));
  if (choice) {
    const href = startHoldHref(choice, block.companyId ?? input.companyId);
    return { text: say("They can't start until you choose how agents may work on this machine.", "can't start until you choose how agents may work on this machine."), ...(href ? { link: { href, label: "Choose now" } } : {}) };
  }
  if (stopped) {
    const href = startHoldHref(stopped, block.companyId ?? input.companyId) ?? `#/settings/${input.companyId}/runner`;
    return { text: say("They can't start while agents are stopped on this machine.", "can't start while agents are stopped on this machine."), link: { href, label: "Change this" } };
  }
  if (allPaused) return { text: say("They start once you resume all work.", "starts once you resume all work.") };
  if (companyPaused) return { text: say(`They start once ${companyName} is resumed.`, `starts once ${companyName} is resumed.`) };
  if (agentPaused) return { text: say("They start once you press Start next to their name on the Agents page.", "starts once you press Start next to their name on the Agents page.") };
  if (noAccount && noRunner) return { text: say("They start once an account and the runner are connected.", "starts once an account and the runner are connected.") };
  if (noAccount) return { text: say("They start once an account is connected.", "starts once an account is connected.") };
  if (noRunner) return { text: say("They start once the runner is connected.", "starts once the runner is connected.") };
  if (claude) {
    if (claude.installing === true) return { text: say("They start once Claude Code is installed. Boss Man is still trying.", "starts once Claude Code is installed. Boss Man is still trying.") };
    if (claude.variant === "manual") {
      return { text: say("They can't start until Claude Code is installed. On the machine the runner is on, run `docker compose up --no-deps claude-pack` in the folder that holds docker-compose.yml. The task then starts by itself.", "can't start until Claude Code is installed. On the machine the runner is on, run `docker compose up --no-deps claude-pack` in the folder that holds docker-compose.yml. The task then starts by itself.") };
    }
    if (claude.variant === "manualRestart") {
      return { text: say("They can't start until Claude Code is installed. On the machine the runner is on, run `docker compose up --no-deps claude-pack` in the folder that holds docker-compose.yml. Then restart the runner's container, and the task starts by itself.", "can't start until Claude Code is installed. On the machine the runner is on, run `docker compose up --no-deps claude-pack` in the folder that holds docker-compose.yml. Then restart the runner's container, and the task starts by itself.") };
    }
    if (claude.variant === "restartRunner") {
      return {
        text: say("They can't start until the runner restarts, because it can't use Claude Code before then. Press Restart on the runner page. The task then starts by itself.", "can't start until the runner restarts, because it can't use Claude Code before then. Press Restart on the runner page. The task then starts by itself."),
        link: { href: `#/settings/${input.companyId}/runner`, label: "Open the runner page" },
      };
    }
    if (claude.variant === "waiting" || (!claude.variant && !claude.nextTryAt)) {
      return { text: say("They start once Claude Code is ready. If nothing changes in a few minutes, press Try again.", "starts once Claude Code is ready. If nothing changes in a few minutes, press Try again."), hold: claude };
    }
    if (claude.variant !== "gaveUp") return { text: say("They start once Claude Code is installed. Boss Man is still trying.", "starts once Claude Code is installed. Boss Man is still trying.") };
    const why = claudePackFaultSentence(claude.kind, claude.reason);
    const tail = why ? ` ${why}` : "";
    return { text: say(`They can't start until Claude Code is installed.${tail}`, `can't start until Claude Code is installed.${tail}`), hold: claude };
  }
  if (others.length) return { text: say("They start when they can; the task says what it is waiting for.", "starts when they can; the task says what it is waiting for.") };
  return { text: mode === "wizard" ? `Give it to ${who} now. They start within a minute or so, if they are free.` : `${capWho} starts within a minute or so, if they are free.` };
}
