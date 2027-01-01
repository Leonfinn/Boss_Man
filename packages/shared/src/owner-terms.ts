// The owner terms list (BOS-2709): every Boss Man word the owner reads on a screen, with one plain meaning.
// "points" sat on the Roadmap with no explanation because the people who built and reviewed it already knew
// what a point is. The meaning is written once, here; the screen help (apps/web <Term>, and the Roadmap's
// "How the status is worked out" list) and the website glossary (apps/site/src/guides/glossary.md, held
// to this list by a test) both read it. A reviewer approving a change to an owner screen names its new
// words on a "New words:" line, and each name has to be in this list.

export interface OwnerTerm {
  /** Stable key, used by `<Term id>` and the render test. */
  id: string;
  /** The word as the owner reads it, capitalised for a heading or glossary entry. */
  term: string;
  /** One plain sentence or two, for someone who has never used Boss Man. At least OWNER_TERM_MIN_CHARS. */
  meaning: string;
  /** Matches the word in a screen's text. The render test uses it to find the word on a screen. */
  pattern: RegExp;
  /** The glossary entry's link: the guide's title (the link text; BOS-3791, never "Guide N") and its section, when the glossary carries this term. */
  glossary?: { guide: string; path: string };
}

export const OWNER_TERM_MIN_CHARS = 20;

export const OWNER_TERMS: readonly OwnerTerm[] = [
  {
    id: "points",
    term: "Points",
    meaning: "How big a ticket is: a number it is given when it is planned. A bigger number means more work. The Roadmap adds up the points still to do to forecast when a milestone finishes.",
    pattern: /\bpoints?\b/i,
    glossary: { guide: "How Boss Man works", path: "/guides/how-boss-man-works#features-tasks-and-sub-tasks" },
  },
  {
    id: "no-size",
    term: "No size",
    meaning: "A ticket nobody has given points yet. It adds nothing to the points left, so a forecast with unsized tickets is only as good as the sized ones.",
    pattern: /\bno size\b/i,
    glossary: { guide: "How Boss Man works", path: "/guides/how-boss-man-works#features-tasks-and-sub-tasks" },
  },
  {
    id: "pace",
    term: "Pace",
    meaning: "How many points of a milestone were finished each week over the last 4 weeks. Boss Man uses it to guess when the rest will be finished.",
    pattern: /\bpace\b/i,
    glossary: { guide: "How Boss Man works", path: "/guides/how-boss-man-works#features-tasks-and-sub-tasks" },
  },
  {
    // BOS-4925: a figure filled in from older records rather than a dated note made at the time.
    id: "estimated",
    term: "Estimated",
    meaning: "Boss Man worked this out from older records, not from a dated note made at the time, so treat it as a best guess.",
    pattern: /\bestimated\b/i,
  },
  {
    // BOS-3742: the ticket's Status tag and the Review column on every screen (BOS-3711).
    id: "in-review",
    term: "In review",
    meaning: "The work is handed in and the reviewers are reading it. When they all pass it, Boss Man checks and merges it for you.",
    pattern: /\bin review\b/i,
    glossary: { guide: "The board and Decisions", path: "/guides/board-and-decisions#the-three-review-lanes" },
  },
  {
    // BOS-3742: the Review column's own lane on the Board and the ticket's wait line.
    id: "being-checked",
    term: "Being checked",
    meaning: "Handed in, and Boss Man is running the first quick check before anyone reviews it. If that check fails, the work goes back to its agent.",
    pattern: /(?<!live, )\bbeing checked\b/i,
  },
  {
    // BOS-3742: the Review column's lane for approved work on its way in.
    id: "approved-merging",
    term: "Approved, merging",
    meaning: "Every reviewer approved it, and Boss Man is checking and merging it into the project by itself.",
    pattern: /\bapproved, merging\b/i,
    glossary: { guide: "The board and Decisions", path: "/guides/board-and-decisions#the-three-review-lanes" },
  },
  {
    // BOS-3742: the Review column's lane for approved work kept from merging on purpose.
    id: "passed-held",
    term: "Passed, held",
    meaning: "Every reviewer passed it, but the merge waits on purpose: on another task being merged and live, or on a reviewer's hold. Nothing is wrong, and it merges by itself when that ends.",
    pattern: /\bpassed, held\b/i,
  },
  {
    // BOS-3742: the Review column's lane for tickets whose next step is the owner's.
    id: "waiting-for-you",
    term: "Waiting for you",
    meaning: "The next step is yours: answer the card, review and approve it, or do the step it asks. It moves on as soon as you do.",
    pattern: /\bwaiting for you\b/i,
  },
  {
    // BOS-2934: the Board's "Merged" lane, its card tag and the Dashboard strip count these apart from "watching".
    id: "waiting-for-go-live",
    term: "Waiting for go-live",
    meaning: "Merged, but the update that carries it is not on the server or the runners yet.",
    pattern: /\bwaiting for go-live\b/i,
  },
  {
    // BOS-3160: "Watching" is the Board lane (and stored state) for merged work still waiting on go-live or its live check.
    id: "watching",
    term: "Watching",
    meaning: "Merged work that is waiting for its update to go live or for its after-merge check. It moves on by itself.",
    pattern: /\bwatching\b/i,
  },
  {
    // BOS-2919: the Docker build cache on the Server health panel (the deployer's `docker system df` reading).
    id: "rebuild-leftovers",
    term: "Rebuild leftovers",
    meaning: "Pieces Docker keeps on the disk to speed up building a server update; they are safe to clear.",
    pattern: /\brebuild leftovers\b/i,
  },
  {
    // BOS-3455: the last line of a figures card whose parts add up to a total (the Server health disk card first).
    id: "not-itemised",
    term: "Not itemised",
    meaning: "The part of a total that the lines above it do not break down. It is the total minus those lines, so the lines and this one always add up to the total. On the disk card it holds the host's own files, other apps on the disk and anything Boss Man does not measure yet.",
    pattern: /\bnot itemised\b/i,
  },
  {
    // BOS-3536: the second group on Funding's "Work outside tickets" section.
    id: "chaser",
    term: "Chaser",
    meaning: "A run Boss Man starts because work on a ticket has stopped or is late.",
    pattern: /\bchasers?\b/i,
  },
  {
    // BOS-3455: a part of the Server health disk card.
    id: "reserved-by-the-filesystem",
    term: "Reserved by the filesystem",
    meaning: "Space the disk keeps back for the system administrator, usually about 5% of an ext4 disk. No file uses it, but nothing else can either, so the disk's used figure counts it.",
    pattern: /\breserved by the filesystem\b/i,
  },
  {
    // BOS-3455: the leftover line of a figures card when its parts come to more than its total.
    id: "overlap",
    term: "Overlap",
    meaning: "How much the lines of a figures card add up to more than the total above them. It happens when the lines were read at different times, or when two of them count the same thing.",
    pattern: /^overlap$/i,
  },
  {
    // BOS-2965, BOS-3160: the live half of the Watching lane, never the lane's total.
    id: "checking-live",
    term: "Checking live",
    meaning: "Merged and live, and its after-merge check is still being made. It moves on by itself.",
    pattern: /\bchecking live\b/i,
  },
  {
    // BOS-3211: the Merges tab's line and a held row's label while workflow-file changes wait for a Release to release or be refused.
    id: "release-window",
    term: "Release window",
    meaning: "The time from the docs check reaching main until a Release run releases or is refused (36 hours at most). A scheduled run that skips its release leaves the window open. Changes to the workflow files and to the docs-check line in the changelog wait in it, so the Release can use that docs check. If a Release fails after adding the version tags, the window stays open until a later Release run finishes the release, up to 36 hours. Held changes merge by themselves when it closes.",
    pattern: /\brelease window\b/i,
  },
  {
    // BOS-4157: the Release window line and why text name the CHANGELOG.md record line.
    id: "docs-check-line",
    term: "Docs-check line",
    meaning: "The line in the changelog that records which docs check a Release can use. Changing it while a Release window is open waits until the window closes, like a workflow-file change.",
    pattern: /\bdocs-check line\b/i,
  },
  {
    // BOS-3256: the Company settings page. A purpose is only a starting point the owner can change.
    id: "purpose",
    term: "Purpose",
    meaning: "What a company mostly works on: code in a git repository, documents and the wiki, the machines and services you run, or media. It is only a starting point: picking one fills in the toggles below it, and you can change any of them.",
    pattern: /\bpurpose\b/i,
  },
  {
    id: "toggle",
    term: "Toggle",
    meaning: "One setting on a screen that turns a feature of the company on or off. A purpose sets some toggles for you, and each one can then be changed on its own and stays as you left it.",
    pattern: /\btoggles?\b/i,
  },
  {
    id: "preset",
    term: "Preset",
    meaning: "A set of starting values a choice fills in for you, such as the toggles a purpose sets. A preset is never final: you can change any value it set, and your change stays.",
    pattern: /\bpresets?\b/i,
  },
  {
    // BOS-3258: the setup guide's one-card offer of the team a new company needs.
    id: "starter-team",
    term: "Starter team",
    meaning: "The people a new company is offered in one go right after you pick what it is for: a Scrum Master, a Product Manager, a second reviewer and a Wiki Maintainer, plus the roles your purpose adds. They are all ticked, and you can untick anyone before hiring them together.",
    pattern: /\bstarter team\b/i,
  },
  {
    id: "second-reviewer",
    term: "Second reviewer",
    meaning: "The person who reads medium-sized work before it goes in, so it no longer waits for you. For a company that works on code it is the Senior Developer; for the others it is a plain reviewer who follows the purpose's own review.",
    pattern: /\bsecond review(er)?\b/i,
  },
  {
    // BOS-3334: the Funding card lists what Boss Man spends on its own calls, not only its agents' runs.
    id: "boss-man-itself",
    term: "Boss Man itself (not an agent run)",
    meaning: "Spending Boss Man makes on its own rather than through one of your agents: the search that finds wiki pages and past answers by meaning, and the optional second opinion on a permission card. It is counted on the funding source whose key those calls use.",
    pattern: /\bboss man itself\b/i,
  },
  {
    id: "wiki-search-embeddings",
    term: "Wiki search embeddings",
    meaning: "The paid calls behind the wiki's meaning search: each page and piece of text is turned into a list of numbers (an embedding) once, by the company's chosen provider, so search can find close matches even when the words differ.",
    pattern: /\bwiki search embeddings\b/i,
  },
  {
    // BOS-3382: a spending cap whose agents ran a model with no price can't be measured by adding up cost.
    id: "not-measurable",
    term: "Not measurable",
    meaning: "A spending cap says this when some of the runs under it used a model Boss Man has no price for, so their cost is not counted and the cap cannot tell how much is really left. The dollar figure still counts the runs it can price.",
    pattern: /\bnot measurable\b/i,
  },
  {
    id: "permission-second-opinion",
    term: "Permission second opinion",
    meaning: "An optional paid call to a model that reads each permission card and gives its own allow-or-deny view before the card reaches you. Off unless you turn it on.",
    pattern: /\bpermission second opinion\b/i,
  },
  {
    // BOS-3425, BOS-3428: the token figures count cached tokens too; the owner meets the words on the Funding page, the Dashboard and the spend page.
    id: "cached-read",
    term: "Cached read",
    meaning: "Prompt text a run re-reads from the model's cache instead of sending again. On a long run it is most of the tokens, so leaving it out makes the total look far too small.",
    pattern: /\bcached read\b/i,
  },
  {
    id: "cached-write",
    term: "Cached write",
    meaning: "Prompt text a run saves into the model's cache the first time, so later turns can read it back. It counts as tokens a run spends, beside input and output.",
    pattern: /\bcached write\b/i,
  },
  {
    // BOS-3719: the read-only panel on the Projects page that shows the one-time correction of past cost figures.
    id: "cost-correction",
    term: "Cost correction",
    meaning: "A one-time read-only page that shows how Boss Man fixed earlier cost figures that were worked out before it knew a model's real price. It changes nothing; it only shows the figures it saw and did.",
    pattern: /\bcost correction\b/i,
  },
  {
    id: "token-priced",
    term: "Token-priced",
    meaning: "A cost worked out from the tokens a run actually used at the model's price, rather than a rough estimate. Boss Man shows it beside the recorded figure so the two can be compared.",
    pattern: /\btoken-priced\b/i,
  },
  {
    // BOS-3649: one place an agent can run at a time, on the Runs page and the Merge queue.
    id: "slot",
    term: "Slot",
    meaning: "One place to run an agent at once, using memory and CPU on the machine. When every slot is busy, work waits in a queue until one frees.",
    pattern: /\bslots?\b/i,
  },
  {
    // BOS-4118: one of the merges Boss Man can run at once, in the merge queue and its stuck banner.
    id: "merge-slot",
    term: "Merge slot",
    meaning: "One of the merges Boss Man can run at once. When every merge slot is taken, approved work waits in the merge queue until one frees.",
    pattern: /\bmerge slots?\b/i,
    glossary: { guide: "Reviews and the merge queue", path: "/guides/reviews-and-merge-queue#the-merge-queue" },
  },
  {
    // BOS-3649: the program an agent runs in (Claude Code, Codex, OpenCode), on the Skills page as "Agent program".
    id: "harness",
    term: "Harness",
    meaning: "The program an agent runs in: Claude Code, Codex or OpenCode. Some can load skills and some can't, and each can use different AI accounts.",
    pattern: /\bharness(es)?\b/i,
  },
  {
    // BOS-3649: a saved point in an agent's run, shown as "Checkpoint" on the ticket page and the run transcript.
    id: "checkpoint",
    term: "Checkpoint",
    meaning: "A saved point in an agent's run: the work that had changed when one of its turns finished, kept so you can see what each turn did.",
    pattern: /\bcheckpoints?\b/i,
  },
  {
    // BOS-3649: the Merge queue's one-at-a-time turn for a change, shown as "Landing turn" on Settings → Checks.
    id: "landing-turn",
    term: "Landing turn",
    meaning: "A change's turn to go into the code while the other approved changes wait, so two changes rebuilt after main moved don't keep pushing past each other.",
    pattern: /\blanding turn\b/i,
  },
  {
    // BOS-3711: the Board lane word for approved work that is merging now OR held behind another merge — a blocker's
    // label names this ("waits on BOS-10 (approved, waiting to merge)"), so it is explained like the other review words.
    id: "approved-waiting-to-merge",
    term: "Approved, waiting to merge",
    meaning: "Every reviewer approved the work. Boss Man merges it by itself when its turn comes, or when whatever it is held for is finished.",
    pattern: /\bapproved,? waiting to merge\b/i,
  },
  {
    // BOS-4466: the one count the start limit uses, shown on the limits screen as "Work in hand".
    id: "work-in-hand",
    term: "Work in hand",
    meaning: "A ticket from the first time it starts until it is merged, done or cancelled, whichever column it sits in (in progress, blocked, held or in review). At the limit, no new ticket starts for that agent or company.",
    pattern: /\bwork in hand\b/i,
  },
  {
    // BOS-3462: the lesson card's scope choice, shown as "Every project in this company" on Decisions.
    id: "every-project",
    term: "Every project in this company",
    meaning: "A lesson you keep for the whole company, not one project: every project's agents read it from then on, including projects you start later.",
    pattern: /\bevery project in this company\b/i,
  },
  {
    // BOS-3729: the "Updates and held starts" table on Settings → Server and runner → Updates.
    id: "held-starts",
    term: "Held starts",
    meaning: "How long, over a day, new agent runs and checks were kept from starting while a server or runner update was going on. Two waits that overlap are counted once.",
    pattern: /\bheld starts\b/i,
  },
  {
    // BOS-3729: the "Merges restarted" column of the same table.
    id: "merges-restarted",
    term: "Merges restarted",
    meaning: "How many times a new server had to start a merge attempt again after it took charge, because that attempt was in the middle of landing.",
    pattern: /\bmerges restarted\b/i,
  },
  {
    // BOS-4438: the line under a key on Settings → Secrets names the fence, away from the screen that sets it.
    id: "agent-fence",
    term: "Agent fence",
    meaning: "A limit on what an agent's commands can touch, on machines that support it: the agent's own folders, away from other tasks, other agents and the runner's keys. It is set under Settings → Permissions.",
    pattern: /\bagent fence\b/i,
    glossary: { guide: "What keeps agents fenced in", path: "/guides/what-keeps-agents-fenced-in#the-agent-fence-each-agent-keeps-to-its-own-folders" },
  },
  {
    // BOS-3726: the "A cheaper model for look-only wakes" section on Settings → Team and CEO.
    id: "look-only-wake",
    term: "Look-only wake",
    meaning: "A run Boss Man starts by itself, such as a scheduled re-check or a nudge, that only reads what is going on and posts a reply or chat answer. A run that nudges, moves a ticket, raises a card, requests a check, writes the wiki or commits counts as real work, not look-only.",
    pattern: /\blook-only wake/i,
  },
  {
    // BOS-3670: a connected project's own files, shown to the owner on the Projects page.
    id: "agent-instruction-files",
    term: "Agent instruction files",
    meaning: "Files in a project's own repository that tell every agent working there what to do: CLAUDE.md, AGENTS.md, agent settings and skills folders.",
    pattern: /\bagent instruction files\b/i,
  },
];

/** BOS-3670: the meaning of "agent instruction files", for the screens that show the words. */
export const INSTRUCTION_FILES_EXPLAINED = OWNER_TERMS.find((t) => t.id === "agent-instruction-files")!.meaning;

/**
 * BOS-3742: the meaning of each Review lane's heading (and a ticket's stage tag), for the screens that show the words.
 * A heading the list does not explain has no entry here, so the lane keeps its own hint.
 */
const reviewStage = (id: string): string | undefined => OWNER_TERMS.find((t) => t.id === id)?.meaning;
export const REVIEW_STAGE_WORDS = {
  inReview: reviewStage("in-review"),
  beingChecked: reviewStage("being-checked"),
  approvedMerging: reviewStage("approved-merging"),
  passedHeld: reviewStage("passed-held"),
  waitingForYou: reviewStage("waiting-for-you"),
} as const;

/** The meaning of a review sub-stage word from the list, or undefined; for a screen that only has the stage key. */
export const reviewStageWords = (stage: "review" | "checking" | "merging" | "held" | "waiting"): string | undefined =>
  stage === "review" ? REVIEW_STAGE_WORDS.inReview : stage === "checking" ? REVIEW_STAGE_WORDS.beingChecked : stage === "merging" ? REVIEW_STAGE_WORDS.approvedMerging : stage === "held" ? REVIEW_STAGE_WORDS.passedHeld : REVIEW_STAGE_WORDS.waitingForYou;

/** BOS-2934: the meaning of "waiting for go-live", for the screens that show the words. */
export const GO_LIVE_EXPLAINED = OWNER_TERMS.find((t) => t.id === "waiting-for-go-live")!.meaning;
/** BOS-2965: the meaning of "watching", for the screens that show the word. */
export const WATCHING_EXPLAINED = OWNER_TERMS.find((t) => t.id === "checking-live")!.meaning;

// --- BOS-3712: one word per family of owner-facing names, enforced on the screens ---

/** Current text that matches a refused name without carrying its meaning, so the guard lets it through. */
export interface FamilyAllowed {
  file: string;
  text: string;
  why: string;
}

/**
 * One family of owner-facing names (BOS-3712). The owner read the code check under nine names, going live under about
 * ten, money limits under three and the machines under five. Each family here names the one word the owner should meet
 * and the other names a screen must not use for the same thing. The family guard
 * (packages/shared/test/owner-families.test.ts) scans apps/web/src and fails on any refused name outside `allowed`.
 */
export interface OwnerFamily {
  /** Stable key, used by the guard's describe block. */
  id: string;
  /** The one word the owner should meet for this family. */
  word: string;
  /** What the family is, in one plain sentence. */
  meaning: string;
  /** The other names for the same thing, which no owner screen may use. Narrow phrases, case-insensitive, whole words. */
  refused: RegExp[];
  /** Current lines that match a refused name without carrying its meaning: repo path, the text run, and why. */
  allowed: FamilyAllowed[];
  /** The plain instruction shown when the guard refuses a line. */
  saysInstead: string;
}

export const OWNER_FAMILIES: readonly OwnerFamily[] = [
  {
    id: "code-check",
    word: "Merge check",
    meaning: "The code check. A quick check runs before reviewers are asked; the merge check is the full test run on approved work just before it merges; the after-merge check runs once the change is live.",
    refused: [/\bpre-merge check\b/i, /\blive check\b/i],
    allowed: [
      // The internal wake reason key; the owner sees its label, "An after-merge check finished".
      { file: "apps/web/src/pages/settings/WakeModels.tsx", text: "live check result", why: "A stored wake reason key, not owner-facing wording: the label beside it says after-merge check." },
    ],
    saysInstead: "Say \"merge check\" for the full test run before a ticket merges, and \"after-merge check\" for the check once it is live.",
  },
  {
    id: "going-live",
    word: "Update",
    meaning: "Putting a new version of Boss Man or its runners live. The owner presses an update; Boss Man swaps it in, tries it, and switches back by itself if anything looks wrong.",
    refused: [/\bnew version\b/i],
    allowed: [
      // A skill has its own versions, apart from Boss Man's updates.
      { file: "apps/web/src/pages/Skills.tsx", text: "Agents get the new version from their next run", why: "An edited skill's version, not Boss Man or a runner going live." },
      { file: "apps/web/src/components/SkillProposal.tsx", text: "This is a new version of a skill you already have", why: "A skill's version, not Boss Man or a runner going live." },
    ],
    saysInstead: "Say \"update\" for putting a new version of Boss Man or a runner live, not \"new version\".",
  },
  {
    id: "money-limit",
    word: "Cap",
    meaning: "A money limit Boss Man enforces: a cap per task or a monthly cap for a project. A \"spending limit\" in a Claude account is the account's own limit, on Anthropic's website.",
    refused: [/\bspending limits?\b/i],
    allowed: [
      // The owner sets this limit on Anthropic's own website, not in Boss Man: it keeps Anthropic's word.
      { file: "apps/web/src/pages/Funding.tsx", text: "set a spending limit in your Claude account", why: "The limit in the owner's Claude account, on Anthropic's site, not a Boss Man cap." },
      { file: "apps/web/src/pages/SetupClaude.tsx", text: "If the site lets you set a spending limit, set one now", why: "The limit in the owner's Claude account, on Anthropic's site, not a Boss Man cap." },
    ],
    saysInstead: "Say \"cap\" for a money limit Boss Man sets, and keep \"spending limit\" only for the limit in the owner's Claude account.",
  },
  {
    id: "machines",
    word: "Runner",
    meaning: "The machine an agent's work runs on. The Boss Man server is the main machine that runs Boss Man; a check worker is a second machine that runs checks only; the host is the computer underneath.",
    refused: [/\bcompany runner\b/i],
    allowed: [
      // The server names where a check ran with this value on the wire; it is data, not a screen word.
      { file: "apps/web/src/check-place.ts", text: "company runner", why: "The server's own value for the runner's place in check rows, mapped to \"this server\" on screen." },
    ],
    saysInstead: "Say \"runner\" for the machine agents run on, not \"company runner\".",
  },
];

/**
 * BOS-2965: the words for the merged-work counts, one phrase per count. The owner read "Merged, watching 60" on the
 * lane heading (go-live + watching) and "58 merged, watching" on the strip (watching alone) as a fault. The Board
 * strip, the lane heading and counts, and the Dashboard all take their words from here, so a phrase names one count.
 */
export const WATCH_WORDS = {
  /** The lane heading; its number is goLive + watching. */
  lane: "Watching",
  goLive: "waiting for go-live",
  // BOS-3160: the lane is headed "Watching" (its number is the total), so the live half cannot also be "N watching".
  watching: "checking live",
} as const;

const norm = (s: string): string => s.trim().toLowerCase().replace(/[\s_]+/g, "-");

/** A term by id or by its words ("Points", "no size"), or undefined. */
export const ownerTerm = (idOrName: string): OwnerTerm | undefined => {
  const k = norm(idOrName);
  return OWNER_TERMS.find((t) => t.id === k || norm(t.term) === k);
};

/** BOS-3283: where the list lives in the repo, so a move or an approval can read a branch's own copy of it. */
export const OWNER_TERMS_PATH = "packages/shared/src/owner-terms.ts";

/** A term as a branch's own copy of the list defines it (the id, the words and the meaning; the pattern is not read). */
export interface BranchOwnerTerm {
  id: string;
  term: string;
  meaning: string;
}

/**
 * BOS-3283: the terms a branch's copy of this file defines, read from its text. The running server's OWNER_TERMS can't
 * hold a term the branch adds, so the "New words:" check also reads this. Only an entry written as plain string literals
 * for `id`, `term` and `meaning` is read, and its meaning must be at least OWNER_TERM_MIN_CHARS long; anything else
 * (a meaning built from a variable, a too-short one) is left out, so the word is refused as before.
 */
export function branchOwnerTerms(fileText: string | null | undefined): BranchOwnerTerm[] {
  const str = String.raw`"((?:[^"\\\n]|\\.)*)"`;
  const gap = String.raw`,\s*(?:\/\/[^\n]*\n\s*)*`;
  const re = new RegExp(String.raw`\bid:\s*${str}${gap}term:\s*${str}${gap}meaning:\s*${str}`, "g");
  const out: BranchOwnerTerm[] = [];
  for (const m of (fileText ?? "").matchAll(re)) {
    try {
      const [id, term, meaning] = [m[1]!, m[2]!, m[3]!].map((s) => JSON.parse(`"${s}"`) as string) as [string, string, string];
      if (id.trim() && term.trim() && meaning.trim().length >= OWNER_TERM_MIN_CHARS) out.push({ id, term, meaning });
    } catch {
      // an escape JSON can't read: leave the entry out
    }
  }
  return out;
}

/** True when the word is in the live list, in the family rulings (BOS-3712), or in the terms a branch defines (BOS-3283). */
const knownWord = (w: string, branch: readonly BranchOwnerTerm[]): boolean => {
  if (ownerTerm(w)) return true;
  const k = norm(w);
  if (OWNER_FAMILIES.some((f) => norm(f.word) === k)) return true;
  return branch.some((t) => t.id === k || norm(t.term) === k);
};

/** The terms whose word appears in a screen's text. */
export const ownerTermsIn = (text: string): OwnerTerm[] => OWNER_TERMS.filter((t) => t.pattern.test(text));

/** The glossary line for a term, as it stands in apps/site/src/guides/glossary.md. */
export const glossaryLine = (t: OwnerTerm): string | null => (t.glossary ? `- **${t.term}**: ${t.meaning} ([${t.glossary.guide}](${t.glossary.path}))` : null);

// --- The "New words:" line on an approval of work that touches an owner screen ---

/** The label a reviewer's line starts with. */
export const NEW_WORDS_LABEL = "New words:";

/** Owner screens: the web app's pages and components. Tests, the API client and styles are not screens. */
const OWNER_SCREEN = /^apps\/web\/src\/(pages|components)\/.+\.tsx$/;

/** True when a change touches an owner screen. */
export const touchesOwnerScreen = (paths: readonly string[]): boolean => paths.some((p) => OWNER_SCREEN.test(p));

/** The reading of a "New words:" line: `none`, or the names listed. null when there is no such line. */
export function newWordsLine(text: string | null | undefined): { none: boolean; words: string[] } | null {
  const m = /\bnew words\s*:[ \t]*([^\n]*)/i.exec(text ?? "");
  if (!m) return null;
  const said = m[1]!.trim().replace(/[.\s]+$/, "");
  if (!said) return null;
  if (/^(none|no new words|nothing)\b/i.test(said)) return { none: true, words: [] };
  const words = said
    .split(/[,;]/)
    .map((w) => w.replace(/^\s*(and\s+)?["'“”]?|["'“”]?\s*$/gi, "").trim())
    .filter(Boolean);
  return words.length ? { none: false, words } : null;
}

/**
 * BOS-3711: the "New words:" splitter breaks on the commas that separate the names, so a term spelled with its own comma
 * ("Approved, merging", "Passed, held") arrives as two pieces. Re-join consecutive pieces and keep the phrase when the
 * whole ("Approved, merging") is a known word, so those terms can be named like any other. Left alone when no re-join
 * matches, so a real unknown piece is still refused.
 */
function knownGroups(pieces: readonly string[], branch: readonly BranchOwnerTerm[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < pieces.length; i++) {
    let matched = false;
    for (let n = 2; n <= 3 && i + n <= pieces.length; n++) {
      const phrase = pieces.slice(i, i + n).join(", ");
      if (knownWord(phrase, branch)) {
        out.push(phrase);
        i += n - 1;
        matched = true;
        break;
      }
    }
    if (!matched) out.push(pieces[i]!);
  }
  return out;
}

/** The unknown names in a "New words:" line, after re-joining any term spelled with its own comma (BOS-3711). */
function unknownNewWords(l: { none: boolean; words: string[] }, branch: readonly BranchOwnerTerm[]): string[] {
  const whole = knownGroups(l.words, branch);
  return whole.filter((w) => !knownWord(w, branch));
}

/** Why a "New words:" line is refused, or null when it is fine. Named words must each be in OWNER_TERMS. */
export function newWordsProblem(text: string | null | undefined, branch: readonly BranchOwnerTerm[] = []): string | null {
  const l = newWordsLine(text);
  if (!l) return NEW_WORDS_REFUSAL;
  const unknown = unknownNewWords(l, branch);
  if (unknown.length) return `Your "${NEW_WORDS_LABEL}" line names ${unknown.map((w) => `"${w}"`).join(", ")}, which ${unknown.length === 1 ? "is" : "are"} not in the owner terms list (packages/shared/src/owner-terms.ts). Add each word there with its plain meaning, show the meaning on the screen, and approve again.`;
  return null;
}

/**
 * BOS-3144: the author's move to review faces the same check as the reviewer's approval (BOS-2709). A change to an owner
 * screen needs a "New words:" line in the move's summary; a named word that is not in OWNER_TERMS is refused by name.
 * Null when the change touches no owner screen or the line is fine.
 */
export function authorNewWordsRefusal(paths: readonly string[], summary: string | null | undefined, branch: readonly BranchOwnerTerm[] = []): string | null {
  if (!touchesOwnerScreen(paths)) return null;
  const l = newWordsLine(summary);
  if (!l) return `${NEW_WORDS_REFUSAL.replace("the approval needs a", "your move to review needs a").replace("in your summary", "in the summary you give with it")}`;
  const unknown = unknownNewWords(l, branch);
  if (!unknown.length) return null;
  return `Your "${NEW_WORDS_LABEL}" line names ${unknown.map((w) => `"${w}"`).join(", ")}, which ${unknown.length === 1 ? "is" : "are"} not in the owner terms list (packages/shared/src/owner-terms.ts). Add each word there with its plain meaning, show the meaning on the screen, and move to review again.`;
}

export const NEW_WORDS_REFUSAL =`This change touches an owner screen, so the approval needs a "${NEW_WORDS_LABEL}" line in your summary: "${NEW_WORDS_LABEL} none" when no screen shows a Boss Man word the owner has not met before, or "${NEW_WORDS_LABEL} word one, word two" naming each new word. Every named word must have its plain meaning in packages/shared/src/owner-terms.ts and be explained on the screen where it first appears. Walk it as a new owner.`;
