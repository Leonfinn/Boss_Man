// Settled owner facts (BOS-3243): the owner's rulings on how Boss Man words something, kept in one list so a later ticket
// can't bring the old wording back.
//
// Why: a ruling used to live only in the ticket that made it. BOS-1648 (16 Nov) gave "is a runner update needed?" one
// answer, and on 30 Nov BOS-3079 wrote a new banner that hedged ("If its build changed how the runners work…"), because
// nothing outside BOS-1648's own tests knew the owner had ruled. The owner caught it on 1 Dec ([[engineering/boss-man-
// cock-ups-from-27-nov-2026]], 1 Dec ~17:10). Each entry below is one ruling: the fact, the owner's own words and date,
// the wording it bans, and the function that gives the right words instead.
//
// What enforces it:
// - packages/shared/test/settled-facts.test.ts runs one guard per entry over the owner-facing source (web pages, server
//   card and alert text, shared wording, the site guides and docs/), unless the entry names its own older guard
//   (`guardedBy`); either way the entry's real banned example must be caught, and its answering function must exist.
// - The card lint (checkAsk in apps/server/src/services/card-check.ts) refuses an agent's or the CEO's card that uses the
//   banned wording of an entry with `cardLint: true`, quoting the owner's ruling back.
// - BOS-3695: the ticket-text lint (settledFactRefusal, how: "ticket") refuses the same wording on create_ticket,
//   update_ticket and ticket_reply, where the next wrong line is written. Entries opt in with `ticketLint: true`.
// - scripts/check-guards.sh settled-facts (also in `all`) runs the guard in under a minute.
//
// Adding a ruling: one entry here, nothing else. Quote the owner exactly (≥ 20 characters) with the date and where they
// said it (chat id, card id or ticket); give narrow banned shapes, not single words; put the real line that broke the
// ruling in `bannedExample`; name the function whose words replace it. Run scripts/check-guards.sh settled-facts: any
// current text it finds is fixed through that function, or listed in `allowed` with why it does not carry the banned
// meaning. A pattern must be case-insensitive (/i); the scanner matches whole words only.

export type SettledFactScan = "web" | "server" | "shared" | "guides" | "docs";

export type SettledFact = {
  /** Stable name, used by the guard's describe block and the card lint's refusal. */
  id: string;
  /** What must always be said instead, one sentence. */
  fact: string;
  /** The owner's words, quoted exactly. */
  ownerWords: string;
  /** The day the owner said it, YYYY-MM-DD. */
  ruledOn: string;
  /** Where they said it: chat or card id, ticket ref, and the fix ticket. */
  source: string;
  /** The banned shapes: narrow phrases, case-insensitive. */
  banned: RegExp[];
  /** A real line that broke the ruling; the guard must catch it. */
  bannedExample: { file: string; text: string };
  /** The function whose words answer the fact. Its file must still export it. */
  answeredBy: { file: string; name: string };
  /** The owner-facing sources the guard scans. */
  scan: SettledFactScan[];
  /** Refuse the banned wording on owner cards too (agent and CEO cards). */
  cardLint: boolean;
  /** BOS-3695: refuse it on create_ticket, update_ticket and ticket_reply text too (title, body, reply). */
  ticketLint?: boolean;
  /** BOS-3695: single files the ruling names outside the `scan` folders, read as the reader sees them (e.g. README.md). */
  alsoScan?: string[];
  /** Current text that matches a banned shape without its meaning: repo path, the text run, and why. */
  allowed: Array<{ file: string; text: string; why: string }>;
  /** An older guard that already scans for this ruling with its own allowed list; the generic scan skips this entry. */
  guardedBy?: string;
};

export const SETTLED_FACTS: SettledFact[] = [
  {
    id: "runner-update-needed",
    fact: "Say whether a runner update is needed (needed, not needed, or can't tell and why), from runnerUpdateNeed; never leave the owner to guess.",
    ownerWords: "this should say if a runner update is needed, not leave the user to guess",
    ruledOn: "2026-12-01",
    source: "owner chat 519cc964 (1 Dec 17:10) on the Updates trial banner; BOS-1648 built the answer, BOS-3240 fixed the banner, BOS-3243 keeps it",
    banned: [
      /if (?:its|the|this) (?:build|update|release|version) changed how the runners? work/i,
      /runners? (?:may|might|could) (?:also )?need (?:updating|rebuilding|an update|a rebuild|to be (?:updated|rebuilt))/i,
      /(?:may|might|could) (?:also )?need (?:a |the )?runner (?:update|rebuild)/i,
      // Not "if a runner update is needed": "say if a runner update is needed" asks for the answer (the owner's own words).
      /if the runners (?:need|changed)/i,
      /Build and update runners (?:too |as well |also )?(?:if|in case)\b/i,
    ],
    bannedExample: {
      file: "apps/web/src/pages/settings/System.tsx",
      text: `              : "If its build changed how the runners work, you can also press Build and update runners now; it is optional and queues the runner update to start when the trial ends."}`,
    },
    answeredBy: { file: "apps/server/src/services/runner-update-need.ts", name: "runnerUpdateNeed" },
    scan: ["web", "server", "shared", "guides", "docs"],
    cardLint: true,
    allowed: [],
  },
  {
    id: "owner-steps-one-version",
    fact: "Steps given to the owner are complete and correct on their own; never 'follow guide X with these changes' or 'same as the last card except'.",
    ownerWords: "I have to flick between different versions of instructions to see which is correct, just give me the correct instructions",
    ruledOn: "2026-10-31",
    source: "CEO lasting note e6cdbd96 (31 Oct 16:32), quoting the owner",
    banned: [
      /follow [^.\n]{0,40}?\b(?:guide|doc|docs|steps|card|instructions|runbook)(?:'s)?\b[^.\n]{0,80}\bwith (?:these|the following) changes/i,
      /same (?:steps )?as (?:the |in the |on the )?(?:guide|doc|docs|last card|previous card|earlier card|other card)\b[^.\n]{0,60}\bexcept\b/i,
    ],
    bannedExample: { file: "card steps", text: "Follow the install guide's step 4 with these changes: use port 3100 instead of 3000." },
    answeredBy: { file: "apps/server/src/services/steps.ts", name: "lintOwnerSteps" },
    scan: ["web", "server", "shared", "guides", "docs"],
    cardLint: true,
    allowed: [],
  },
  {
    id: "who-is-acting",
    fact: "Say someone is acting only from a started run, a ticket's assignee or an alert's time (actionClaim); never a fixed 'X is looking into it' or 'X looks at it'.",
    ownerWords: "Make sure someone does pick these up if it says they are in future",
    ruledOn: "2026-11-25",
    source: "owner chat 0240cdbd (25 Nov 16:07); R60 (BOS-2737); 'looks at' added after the 1 Dec ~15:50 banner 'the CEO looks at BOS-3230' (BOS-3243)",
    banned: [
      /being looked into/i,
      /looking into/i,
      /looked into/i,
      /has been told/i,
      /have been told/i,
      /is handling/i,
      /(?:is|are|'s) on it/i,
      // A named actor only: "until someone looks at why" claims nobody.
      /(?:CEO|Scrum Master|Manager|\$\{[^}]*\})\s+(?:looks|is looking|will look) at\b/i,
    ],
    bannedExample: { file: "apps/server/src/services/merge-line-health.ts", text: "        fix: `The CEO looks at ${fixName(stalled)}.`," },
    answeredBy: { file: "packages/shared/src/action-claim.ts", name: "actionClaim" },
    scan: ["web", "server", "shared"],
    cardLint: false,
    allowed: [],
    guardedBy: "packages/shared/test/owner-figures-wording.test.ts (R60, BOS-2737): CLAIM_ALLOWED",
  },
  {
    id: "owner-led-counts",
    fact: "A count of what waits on the owner is named and worded in one place (owner-figures, figureText), so two screens can't count different things under the same words.",
    ownerWords: "why are there 3 tickets saying answer in decisions but only 2 decision cards",
    ruledOn: "2026-11-25",
    source: "owner, 25 Nov (engineering/boss-man-cock-ups); R43 (BOS-2578, BOS-2583)",
    banned: [/waiting on you/i, /waiting for you/i, /you owe/i, /answers owed/i],
    bannedExample: { file: "apps/web/src/components/Board.tsx", text: "  return <p>{`${tasks} tasks are waiting on you.`}</p>;" },
    answeredBy: { file: "packages/shared/src/owner-figures.ts", name: "figureText" },
    scan: ["web"],
    cardLint: false,
    allowed: [],
    guardedBy: "packages/shared/test/owner-figures-wording.test.ts (R43, BOS-2583): ALLOWED",
  },
  {
    id: "background-slots-all-day",
    fact: "The background run limit (the background slots) applies all day; call them background slots, never overnight slots. 00:00-08:00 is only the owner's quiet time.",
    ownerWords: "stop calling them overnight slots, they run all day",
    ruledOn: "2026-12-04",
    source: "owner chat, 4 Dec ~18:10 UTC, on the CEO's reply about Rosalie's run (engineering/boss-man-cock-ups-from-27-nov-2026); same ruling as BOS-3436 (no day/night split); BOS-3635 keeps it",
    banned: [
      // "overnight slot(s)", "overnight background slot(s)", "overnight run slots": the background limit named after the night.
      /overnight (?:background |run |background run )?slots?/i,
      // "overnight lane" was the background lane's old name (BOS-1099); "overnight background lane/limit/runs" too.
      /overnight (?:background )?lanes?/i,
      /overnight background (?:limit|runs?|agents?)/i,
    ],
    bannedExample: { file: "CEO reply, 4 Dec", text: "Rosalie's run used one of the 2 overnight background slots." },
    answeredBy: { file: "apps/server/src/services/fair-share.ts", name: "HELD_BACKGROUND" },
    scan: ["web", "server", "shared", "guides", "docs"],
    cardLint: true,
    allowed: [],
  },
  {
    id: "promo-video-silent",
    fact: "The promo video is silent (no sound, music or voice-over); say it is silent, or give its measured facts, and never call it one with sound.",
    ownerWords: "there is no sound to the video?",
    ruledOn: "2026-12-05",
    source: "owner, 5 Dec on the cock-ups log (engineering/boss-man-cock-ups-from-4-dec-2026-evening), a repeat of 15 Nov (BOS-1457); the CEO wrote \"with sound\" in a ticket (BOS-3693), the 15 Nov answer says the video was always meant to be silent; BOS-3695 keeps it",
    banned: [
      // "promo video with sound", "full video with audio", "tour with music": the video named as having sound.
      // "with subtitles" and "the silent video" do not match, so saying it is silent is never refused.
      /\b(?:promo|video|tour|clip|film|mp4)\b[^.\n]{0,40}?\bwith (?:sound|audio|music|voice-?over)\b/i,
      // "with sound" named first, then the video: "the video, with sound, …", "silent? no, with audio."
      /\bwith (?:sound|audio|music|voice-?over)\b[^.\n]{0,40}?\b(?:promo|video|tour|clip|film|mp4)\b/i,
    ],
    bannedExample: { file: "README.md", text: "**Watch the full video with sound:**" },
    answeredBy: { file: "scripts/media-facts.mjs", name: "mediaFacts" },
    scan: ["web", "server", "shared", "guides", "docs"],
    cardLint: true,
    ticketLint: true,
    alsoScan: ["README.md"],
    allowed: [
      {
        file: "docs/28-browser-checks.md",
        text: 'the README once said "with sound" about a video that had no audio track (BOS-1569)',
        why: "this guide explains the ruling and quotes the old mistaken line as a cautionary example; it is not a claim about the video",
      },
    ],
  },
  {
    id: "merge-queue-words",
    fact: "Call the place approved work waits the merge queue and one merge that may run at once a merge slot; never the merge line, the merge train, a seat or a train seat.",
    ownerWords: "It should say merge queue, British English remember - merge line makes no more sense than merge train",
    ruledOn: "2026-12-10",
    source: "owner, 10 Dec on BOS-4118; BOS-3642, BOS-3650 and BOS-3647 renamed merge train and train seat to merge line, which the owner also rejected",
    banned: [
      /\bmerge line\b/i,
      /\bmerge trains?\b/i,
      /\btrain seats?\b/i,
      // Hyphenated prose ("merge-line scan", "merge-train seat"), never identifiers such as merge-line-stalled or merge-train.ts.
      /(?<![-\w/])merge-line(?![-_/\w])(?!\.[a-z0-9])/i,
      /(?<![-\w/])merge-train(?:s)?(?![-_/\w])(?!\.[a-z0-9])/i,
    ],
    bannedExample: { file: "apps/web/src/components/MergesStuckBanner.tsx", text: "The merge line has grown for an hour and new starts are not held." },
    answeredBy: { file: "packages/shared/src/owner-figures.ts", name: "mergeQueueWords" },
    scan: ["web", "server", "shared", "guides", "docs"],
    cardLint: true,
    allowed: [
      {
        file: "apps/server/src/services/wake-classes.ts",
        text: "merge line stalled",
        why: "BOS-4118: the old wake reason kept as an alias so a wake queued before the rename still gets its class and treatment",
      },
      {
        file: "apps/web/src/pages/settings/System.tsx",
        text: "merge-train",
        why: "BOS-4118: the checkbox's existing data-testid is a code identifier, not owner-facing text",
      },
      {
        file: "apps/web/src/pages/settings/WakeModels.tsx",
        text: "merge line stalled",
        why: "BOS-4118: the old wake reason kept as a dictionary key (the display label is 'Merging stalled'), matching the alias in wake-classes.ts",
      },
    ],
  },
];

/** The entry with this id; throws on a typo so a caller can't silently read nothing. */
export function settledFact(id: string): SettledFact {
  const f = SETTLED_FACTS.find((x) => x.id === id);
  if (!f) throw new Error(`no settled owner fact "${id}"`);
  return f;
}

export type SettledFactHit = { fact: SettledFact; match: string };

const isLetter = (c: string | undefined) => !!c && /[A-Za-z]/.test(c);

/** Every banned phrase in `text`, as whole words (the scanner's rule), from the entries `which` picks. Pure. */
export function settledFactHits(text: string, which: (f: SettledFact) => boolean = () => true): SettledFactHit[] {
  const hits: SettledFactHit[] = [];
  for (const fact of SETTLED_FACTS.filter(which)) {
    for (const p of fact.banned) {
      for (const m of text.matchAll(new RegExp(p.source, "gi"))) {
        const at = m.index ?? 0;
        if (isLetter(text[at - 1]) || isLetter(text[at + m[0].length])) continue;
        hits.push({ fact, match: m[0] });
        break;
      }
    }
  }
  return hits;
}

/**
 * The rejection when owner card text (the default), or with `how: "ticket"` the title, body or reply of a ticket, uses
 * wording the owner has ruled out, or null. Cards check entries with `cardLint` (BOS-3243); ticket text checks entries
 * with `ticketLint` (BOS-3695). Not overridable: the owner has already ruled.
 */
export function settledFactRefusal(texts: Array<string | null | undefined>, opts: { how?: "card" | "ticket" } = {}): string | null {
  const text = texts.filter(Boolean).join("\n");
  if (!text) return null;
  const ticket = opts.how === "ticket";
  const hits = settledFactHits(text, (f) => (ticket ? f.ticketLint === true : f.cardLint));
  const seen = new Set<string>();
  const parts = hits
    .filter((h) => (seen.has(h.fact.id) ? false : (seen.add(h.fact.id), true)))
    .map((h) => `It says "${h.match}". The owner settled this on ${h.fact.ruledOn}: "${h.fact.ownerWords}". ${h.fact.fact} (settled fact ${h.fact.id}; the words come from ${h.fact.answeredBy.name})`);
  if (!parts.length) return null;
  return ticket
    ? `This ticket text uses wording the owner has ruled out. ${parts.join(" ")} Reword it and make the call again.`
    : `This card uses wording the owner has ruled out. ${parts.join(" ")} Rewrite it and raise the card again.`;
}
