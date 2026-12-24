// Acceptance criteria on tickets: the same shape as engagements.acceptanceCriteria, plus the
// check that the author reported pass or fail for each before a review, and the checklist the
// reviewer sees. The verdict parser is deliberately plain text matching, not NLP: the refusal
// message tells the author exactly what to write, and what it cannot tie to a criterion counts
// as missing. Shared so the server's review gate and the web's checklist agree exactly.
import { z } from "zod";
import { factClauses, namesHostFact } from "./host-facts.js";
import { namesPage, pageClauses } from "./page-clause.js";

/** A criterion as stored: a plain string, checked before merge (old rows stay strings), or the
 * `{ text, after: "merge" }` form for a check only a real host can settle (DR-024 #5). */
export type Criterion = string | { text: string; after: "merge" };

/** The criterion's own words, without its after-merge mark. */
export const criterionText = (c: Criterion): string => (typeof c === "string" ? c : c.text);

/** True when the criterion is checked after merge, so reviewers skip it. */
export const isAfterMerge = (c: Criterion): boolean => typeof c !== "string" && c.after === "merge";

/** The stored criteria as plain text, for the forms and tools that only take a list of strings. */
export const criteriaText = (criteria: readonly Criterion[]): string[] => criteria.map(criterionText);

const criterionSchema = z.union([z.string().trim().min(1).max(500), z.object({ text: z.string().trim().min(1).max(500), after: z.literal("merge") })]);

/** Same limits as engagements' Terms (app.ts, mcp.ts): up to 10 non-empty criteria, capped length.
 * Only the max is enforced here: an empty list means "no criteria", which is allowed everywhere. */
export const acceptanceCriteriaSchema = z.array(criterionSchema).max(10);

/** Parses a value that may hold criteria (a stored jsonb column, an API body) and returns `fallback` when it doesn't. */
export const readCriteria = (value: unknown, fallback: readonly Criterion[] = []): Criterion[] => {
  const parsed = acceptanceCriteriaSchema.safeParse(value);
  return parsed.success ? parsed.data : [...fallback];
};

export type Verdict = "pass" | "fail" | null;

/** Lowercase and flatten whitespace so matching ignores case and double spaces. */
const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ");

/** Filler words that carry none of a criterion's meaning once it is parsed apart. */
const STOP = new Set(["a", "an", "the", "and", "or", "is", "are", "was", "be", "been", "to", "of", "for", "in", "on", "with", "it", "its", "each", "every", "this", "that", "these", "those", "which", "when", "if", "any", "all"]);

/** Criterion words minus the filler; numbers stay, they often are the check itself. */
const tokens = (s: string) => norm(s).split(/[^a-z0-9]+/).filter((w) => w.length >= 2 && !STOP.has(w));

const PASS = /\b(pass|passed|passes|passing|ok|done|yes|green|✓|✔)\b/i;
const FAIL = /\b(fail|failed|fails|failing|broken|red|✗|✘)\b/i;
const VERDICT_WORDS = /\b(?:pass|passed|passes|passing|ok|done|yes|green|fail|failed|fails|failing|broken|red)\b/gi;

/** A single verdict word (no global flag), for checking tokenised words. */
const VERDICT_TOKEN = /^(?:pass|passed|passes|passing|ok|done|yes|green|fail|failed|fails|failing|broken|red)$/i;

/** The base form of a pass or fail word, so its inflections count as the same word (BOS-4665). */
const verdictBase = (w: string): string => {
  const s = w.toLowerCase();
  if (/^pass(?:ed|es|ing)?$/.test(s)) return "pass";
  if (/^fail(?:ed|s|ing)?$/.test(s)) return "fail";
  return s;
};

type WordAt = { word: string; start: number; end: number };

/** The criterion-style words of a text with their positions in it: lowercase, filler and one-letter words dropped. */
function wordsAt(s: string): WordAt[] {
  const out: WordAt[] = [];
  for (const m of s.matchAll(/[a-z0-9]+/gi)) {
    const word = m[0].toLowerCase();
    if (word.length < 2 || STOP.has(word)) continue;
    out.push({ word, start: m.index!, end: m.index! + m[0].length });
  }
  return out;
}

/**
 * BOS-3344: a sentence that restates a criterion carries the criterion's own verdict words, which are not a verdict.
 * BOS-2659's criterion "no GitHub run fails on a guard ... that the quick check passed" was closed with that sentence
 * plus ": pass", the "fails" it restated outvoted the pass, and Boss Man opened a follow-up for a check that passed.
 * So each verdict word the criterion holds is taken out of the sentence once (same word, any case) before the sentence
 * is read; a bare restatement then reads as not reported, and the author's own pass or fail still counts.
 * BOS-4665: a restatement with a present-participle inflection of the criterion's own word ("failing" for the
 * criterion's "fails", "the next seated member failing while waiting") is the same restatement, but only when the
 * sentence has no other verdict word of its own: a real observation ("one GitHub run failed on a guard", "one run
 * failing on a guard, the rest passed") keeps its fail word. Past-tense "failed"/"passed" is never mapped onto the
 * criterion's word, because that is how a real report is normally written. A verdict explicitly appended after a
 * colon (": fail", ": pass") is the author's and still counts.
 */
function withoutOwnWords(sentence: string, criterion: string): string {
  const own = new Map<string, number>();
  const ownWords: Array<{ word: string; base: string; prev: string | null; next: string | null }> = [];
  const cWords = wordsAt(criterion);
  cWords.forEach((w, i) => {
    if (!VERDICT_TOKEN.test(w.word)) return;
    own.set(w.word, (own.get(w.word) ?? 0) + 1);
    ownWords.push({
      word: w.word,
      base: verdictBase(w.word),
      prev: cWords[i - 1]?.word ?? null,
      next: cWords[i + 1]?.word ?? null,
    });
  });
  if (!own.size) return sentence;
  const sWords = wordsAt(sentence);
  const left = new Map(own);
  const leftovers: Array<{ at: number; w: WordAt }> = [];
  sWords.forEach((w, i) => {
    if (!VERDICT_TOKEN.test(w.word)) return;
    const n = left.get(w.word) ?? 0;
    if (n > 0) {
      left.set(w.word, n - 1);
      return;
    }
    leftovers.push({ at: i, w });
  });
  const replacements: Array<{ start: number; end: number; word: string }> = [];
  let allRestated = true;
  for (const { at, w } of leftovers) {
    if (/:\s*$/.test(sentence.slice(0, w.start))) continue;
    if (!w.word.endsWith("ing")) {
      allRestated = false;
      continue;
    }
    const base = verdictBase(w.word);
    const prev = sWords[at - 1]?.word ?? null;
    const next = sWords[at + 1]?.word ?? null;
    const match = ownWords.find((c) => c.base === base && c.prev === prev && c.next === next);
    if (!match) {
      allRestated = false;
      continue;
    }
    if (match.word !== w.word) replacements.push({ start: w.start, end: w.end, word: match.word });
  }
  let out = sentence;
  if (allRestated) {
    for (const r of replacements.reverse()) out = out.slice(0, r.start) + r.word + out.slice(r.end);
  }
  return out.replace(VERDICT_WORDS, (w) => {
    const l = own.get(w.toLowerCase()) ?? 0;
    if (!l) return w;
    own.set(w.toLowerCase(), l - 1);
    return " ";
  });
}

/** "1 pass", "C2 fail: why", "3: ok": a criterion's number (in criteria order) then its verdict word. */
const NUMBERED = /^(?:criterion\s+|c)?(\d{1,2})\s*[:=)-]?\s*(pass(?:ed|es|ing)?|ok|done|yes|green|✓|✔|fail(?:ed|s|ing)?|broken|red|✗|✘)(?!\w)/i;

/** Verdicts given by number; only where a segment (split on . ; , and newlines) starts with the number, so
 * "Suite: 3 passed" is not criterion 3. The first one stated for a number wins, numbers out of range are ignored. */
function numberedVerdicts(count: number, segments: readonly string[]): Map<number, { verdict: Exclude<Verdict, null>; at: number }> {
  const found = new Map<number, { verdict: Exclude<Verdict, null>; at: number }>();
  segments.forEach((seg, at) => {
    const m = NUMBERED.exec(seg.trim());
    if (!m) return;
    const n = Number(m[1]);
    if (n < 1 || n > count || found.has(n)) return;
    found.set(n, { verdict: FAIL.test(m[2]!) ? "fail" : "pass", at });
  });
  return found;
}

/**
 * BOS-2942: only the verdicts given by number ("1 pass", "Criterion 4 passed"), one per criterion in criteria order,
 * null where none is stated. No word reading, so a check-ticket close can tell a stated verdict from a guessed one.
 */
export function readNumberedVerdicts(count: number, note: string | null | undefined): Verdict[] {
  const segs = (note ?? "").split(/[.;\n]/).map((s) => s.trim()).filter(Boolean).flatMap((s) => s.split(","));
  const found = numberedVerdicts(count, segs);
  return Array.from({ length: count }, (_, i) => found.get(i + 1)?.verdict ?? null);
}

/**
 * A verdict Boss Man wrote from the owner's answer on a card (BOS-1155): `Owner answered "..." (the owner): 5 pass and 6 fail — ...`.
 * cardAnswerLine writes it with no . ; or , in it, so it is always one segment. A later verdict the ticket's
 * own author reports for the same criterion replaces it; the card line never counts as the author's words.
 */
const CARD_LINE = /^(?:Owner answered .*?\) ?|Check ticket [A-Za-z0-9-]{1,40} reported): ((?:\d{1,2} (?:pass|fail)(?: and )?)+)/;

/**
 * The note line for a split-out check ticket that closed (BOS-1794): `Check ticket BOS-12 reported: 3 pass — "criterion" — "check title"`.
 * Read like a card answer: by its number, standing in until the ticket's own author reports that criterion again.
 */
export function checkTicketLine(ref: string, n: number, verdict: "pass" | "fail", criterion: string, title: string): string {
  const plain = (s: string) => s.replace(/[.;,\n]+/g, " ").replace(/\s+/g, " ").trim();
  return `Check ticket ${plain(ref).replace(/\s/g, "")} reported: ${n} ${verdict} — "${plain(criterion)}" — "${plain(title).slice(0, 120)}"`;
}

/** What an option means for the criteria its card settles (BOS-1155). */
export type OptionVerdicts = Record<string, "pass" | "fail" | "none">;

/** Null when `map` gives every option exactly one of pass, fail or none (and names no other option); otherwise the refusal text. */
export function optionVerdictsRefusal(options: readonly string[], map: Record<string, string> | undefined | null): string | null {
  const how = "A card that settles an after-merge check needs optionVerdicts: for each option, whether choosing it means the check passed (\"pass\"), failed (\"fail\") or says nothing about it (\"none\"), e.g. {\"Close it on the tests\": \"pass\", \"Keep it open\": \"none\"}. Boss Man never guesses this from the option's words.";
  if (!map || !Object.keys(map).length) return how;
  const bad = options.filter((o) => !["pass", "fail", "none"].includes(map[o] as string));
  if (bad.length) return `optionVerdicts has no pass, fail or none for ${bad.map((o) => `"${o}"`).join(", ")}. ${how}`;
  const extra = Object.keys(map).filter((k) => !options.includes(k));
  if (extra.length) return `optionVerdicts names ${extra.map((o) => `"${o}"`).join(", ")}, which ${extra.length === 1 ? "is" : "are"} not an option on the card. Use each option's exact text.`;
  return null;
}

/** The note line for a card answer. `said` and `question` have their separators removed so the line stays one segment. */
export function cardAnswerLine(question: string, by: string, verdicts: ReadonlyArray<{ n: number; verdict: "pass" | "fail"; text: string }>, said: string): string {
  const plain = (s: string) => s.replace(/[.;,\n]+/g, " ").replace(/\s+/g, " ").trim();
  const nums = verdicts.map((v) => `${v.n} ${v.verdict}`).join(" and ");
  const cue = verdicts.map((v) => `"${plain(v.text)}"`).join(" and ");
  return `Owner answered "${plain(question).slice(0, 120)}" (${by}): ${nums} — ${cue} — "${plain(said)}"`;
}

/**
 * Reads the author's pass/fail for each criterion out of the state note. The note is cut into
 * sentences (on . ; and newlines); a sentence counts for a criterion when it contains enough of
 * the criterion's words (60%, or every word if the criterion has few), and that sentence's pass
 * or fail word is the verdict. Numbered verdicts ("1 pass; 2 fail: why", "C3 ok") in criteria order
 * also count when they start a segment; a fail from either reading wins. The word reading withholds its pass from a
 * sentence that starts with a numbered verdict (BOS-2144, BOS-4604), so its words can't give another criterion a pass,
 * while a fail it states in words still counts; a later numbered sentence for a criterion that already has a numbered
 * verdict is still read by its words so a restated fail is not lost (BOS-4604). A criterion no sentence claims comes
 * back as null: not reported.
 */
export function readVerdicts(criteria: readonly Criterion[], note: string | null | undefined): Array<{ criterion: string; verdict: Verdict }> {
  const texts = criteria.map(criterionText);
  const all = (note ?? "").split(/[.;\n]/).map((s) => s.trim()).filter(Boolean);
  // Card answers are read by their numbers (BOS-1155), never by the words they quote.
  const cards = new Map<number, { verdict: "pass" | "fail"; at: number }>();
  all.forEach((seg, at) => {
    const m = CARD_LINE.exec(seg);
    if (!m) return;
    for (const v of m[1]!.matchAll(/(\d{1,2}) (pass|fail)/g)) cards.set(Number(v[1]), { verdict: v[2] as "pass" | "fail", at });
  });
  const segments = all.map((s) => (CARD_LINE.test(s) ? "" : s));
  const bag = segments.map((s) => new Set(tokens(s)));
  const raw = segments;
  // The segment each numbered verdict sits in (a segment may hold commas, which also split verdicts).
  // A sentence that starts with a numbered verdict ("1 pass: ...", "1 pass, 2 fail") withholds its pass from
  // word matching (BOS-4604), but a fail stated in its words still counts, and a later numbered sentence for a
  // number that already has its verdict is still word-read so a restated fail is not lost. A mid-sentence count
  // ("..., 2 ok of 5 checks") is not a numbered sentence.
  const numberedAt = new Map<number, { verdict: Exclude<Verdict, null>; at: number }>();
  const numberedSentences = new Set<number>();
  const numbersLeading = new Map<number, Set<number>>();
  segments.forEach((s, at) => {
    for (const [n, v] of numberedVerdicts(texts.length, s.split(","))) {
      if (v.at === 0) {
        numberedSentences.add(at);
        const led = numbersLeading.get(at) ?? new Set<number>();
        led.add(n);
        numbersLeading.set(at, led);
      }
      if (!numberedAt.has(n)) numberedAt.set(n, { verdict: v.verdict, at });
    }
  });
  return texts.map((criterion, idx) => {
    const byNumber = numberedAt.get(idx + 1) ?? null;
    const want = tokens(criterion);
    let verdict: Verdict = null;
    let wordAt = -1;
    if (want.length) {
      const need = want.length <= 2 ? want.length : Math.ceil(want.length * 0.6);
      let best = -1;
      for (let i = 0; i < bag.length; i++) {
        // A sentence that starts with a numbered verdict withholds a pass from word matching (BOS-2144, BOS-4604):
        // restating a criterion worded with a negated fail ("no failed step", "nothing fails") must not turn
        // that pass into a fail, and its words must not give another criterion a pass. A fail stated in its words
        // still counts (Rod, BOS-4604), and a later numbered sentence for this criterion's number (whose first
        // verdict was kept in another sentence) is still word-read so a restated fail is not lost (Jane, BOS-4604).
        // Other sentences are still read, so a fail stated elsewhere still wins; so does a fail word in a sentence
        // whose "2 ok" is only a count after a comma.
        if (numberedSentences.has(i)) {
          const leadsThis = numbersLeading.get(i)?.has(idx + 1) ?? false;
          if (leadsThis && byNumber?.at === i) continue;
          if (!leadsThis && !FAIL.test(withoutOwnWords(raw[i]!, criterion))) continue;
        }
        const hit = want.filter((w) => bag[i]!.has(w)).length;
        if (hit >= need && hit > (best < 0 ? 0 : want.filter((w) => bag[best]!.has(w)).length)) best = i;
      }
      if (best >= 0) {
        const said = withoutOwnWords(raw[best]!, criterion);
        // A criterion with no fail word in it ("Tests pass") restated as "The tests pass on main." still affirms it:
        // with no fail word the criterion can only be restated in its passing sense, so that reads as pass, as it did
        // before. Only a criterion that holds a fail word ("no run fails") makes a bare restatement not reported.
        verdict = FAIL.test(said) ? "fail" : PASS.test(said) || (!FAIL.test(criterion) && PASS.test(raw[best]!)) ? "pass" : null;
        if (verdict) wordAt = best;
      }
    }
    // A fail from either reading wins, so stray prose can never turn a stated fail into a pass.
    let at = -1;
    if (byNumber?.verdict === "fail" || verdict === "fail") {
      verdict = "fail";
      at = byNumber?.verdict === "fail" ? byNumber.at : wordAt;
    } else {
      verdict = byNumber?.verdict ?? verdict;
      at = byNumber ? byNumber.at : wordAt;
    }
    // The owner's answer on a card stands in until the author reports the criterion: a verdict the author
    // wrote later replaces it, and one written earlier is overruled by a card fail only (BOS-1155).
    const card = cards.get(idx + 1);
    if (card && !(verdict && at > card.at)) {
      if (card.verdict === "fail" || !verdict) verdict = card.verdict;
    }
    return { criterion, verdict };
  });
}

/**
 * How many of the criterion's words a piece of text must contain to count as being about it (BOS-963). Lower
 * than readVerdicts' 60%: a card needn't restate a criterion, only plainly refer to its subject, and matching
 * one wrongly is safe (the answer still needs a pass or fail word, and the criterion it names is the one on
 * the card). Short criteria still need every word.
 */
const wordsNeeded = (want: readonly string[]) => (want.length <= 3 ? want.length : Math.max(3, Math.ceil(want.length * 0.4)));

/** True when `text` carries enough of the criterion's own words to be about it (BOS-963). */
export function mentionsCriterion(criterion: string, text: string): boolean {
  const want = tokens(criterion);
  if (!want.length) return false;
  const bag = new Set(tokens(text));
  return want.filter((w) => bag.has(w)).length >= wordsNeeded(want);
}

/** How many of the criterion's words `text` carries: used to name the closest one when none matches (BOS-963). */
export const criterionOverlap = (criterion: string, text: string): number => {
  const bag = new Set(tokens(text));
  return tokens(criterion).filter((w) => bag.has(w)).length;
};

/**
 * The after-merge criteria a card is about, matched by what the card asks and offers (BOS-963): a card raised
 * to settle a live check names it in its question or its options, even when the wording differs from the
 * criterion's, and that answer must record against that criterion. An empty list means the card doesn't name
 * any after-merge criterion, so its answer settles nothing by itself.
 */
export function criteriaForCard(criteria: readonly Criterion[], question: string, options: readonly string[]): number[] {
  const said = `${question}\n${options.join("\n")}`;
  return criteria.flatMap((c, i) => (isAfterMerge(c) && mentionsCriterion(criterionText(c), said) ? [i] : []));
}

/**
 * The criteria the author gave no pass or fail verdict for; empty means the note covers them all.
 * `only` narrows it: "before" is the review gate (after-merge criteria never hold up a review), and
 * "after" is the done gate once the work has merged.
 */
export function missingVerdicts(criteria: readonly Criterion[], note: string | null | undefined, only?: "before" | "after"): string[] {
  const keep = (c: Criterion) => !only || (only === "after" ? isAfterMerge(c) : !isAfterMerge(c));
  return readVerdicts(criteria, note)
    .filter((r, i) => keep(criteria[i]!) && r.verdict === null)
    .map((r) => r.criterion);
}

/** What replaces a pass that was given before the work was live (BOS-2076). It holds no pass or fail word. */
export const NOT_YET_CHECKED = "not yet checked";

/**
 * BOS-4264: wording an owner's answer or note uses when the problem is still there. It is deliberately narrow: the words
 * that plainly say a check failed ("still wrong", "still broken", "not fixed", "still shows", "doesn't work"), never a
 * bare pass or fail word. On BOS-3970 the owner answered a criterion card with "it's changed but still wrong, the account
 * is $0 at the moment" on a pass-mapped option, and the criterion was recorded as passed and the ticket closed.
 * The reviews of round 2 asked for two things: "still shows" and "no change" must not fire on a pass ("Pass, no change
 * needed", "it still shows the account name correctly"), and "still not right" / "doesn't work" must still fire.
 */
const STILL_WRONG = [
  /\b(?:still\s+)?not\s+(?:right|correct)\b(?!\s+(?:now|any\s+more|anymore)\b)/i,
  /\b(?:doesn'?t|does\s+not|didn'?t|did\s+not)\s+(?:work|show|display|read|update)\b/i,
  /\bstill\s+(?:wrong|broken|bad|buggy)\b/i,
  /\bnot\s+(?:right|correct|fixed|working)\s+yet\b/i,
  /\bstill\s+not\s+(?:fixed|working|work)\b/i,
  /\bstill\s+(?:the\s+same|fails?|failing|happens?|happening|doesn'?t|can'?t|cannot)\b/i,
  /\b(?:not|never|isn'?t|wasn'?t|is\s+not|was\s+not)\s+(?:been\s+)?fixed\b/i,
  /\b(?:didn'?t|did\s+not|doesn'?t|does\s+not|won'?t|will\s+not)\s+(?:fix|work)\b/i,
  /\bnot\s+working\b/i,
  /\b(?:the\s+)?same\s+(?:problem|issue|error|mistake)\b/i,
  // "No change" only when it stands alone; "no change needed" is a pass.
  /\bno\s+change\b(?!\s+(?:needed|required|necessary)\b)/i,
];
/** A "still shows/has/gets X" clause, read one sentence at a time so a good clause never hides a bad one after it. */
const STILL_SHOWS = /\bstill\s+(?:shows?|showing|has|have|gets?|getting)\s+([^.;\n]*)/gi;
/** The words in such a clause that say it is fine. */
const GOOD_AFTER_SHOWS = /\b(?:correct(?:ly)?|right(?:ly)?|properly|as\s+expected|fine|good|ok|okay|yes|works?|working)\b/i;
/** BOS-4264: wording that says the problem is gone, so a "still wrong" reading must not fire on it. */
const NO_LONGER_WRONG =
  /\b(?:no\s+longer|not\s+any\s+more|not\s+anymore)\b[^.;\n]{0,30}\b(?:wrong|broken|failing|shows?|happens?)\b|\bnot\s+(?:still\s+)?wrong\b|\bno\s+longer\s+(?:wrong|broken)\b/i;
/** A "doesn't work" style phrase is always a fail, whatever good words stand beside it. */
const NOT_WORKING_PHRASE = /\b(?:doesn'?t|does\s+not|didn'?t|did\s+not)\s+(?:work|show|display|read|update)\b/i;

/** Whether a "still shows/has X" clause actually says the problem remains. */
const stillShowsAProblem = (t: string): boolean => {
  for (const m of t.matchAll(STILL_SHOWS)) if (!GOOD_AFTER_SHOWS.test(m[1] ?? "")) return true;
  return false;
};

/** BOS-4264: true when an owner's answer or note plainly says the problem remains ("still wrong", "not fixed", "still shows"). */
export const saysStillWrong = (text: string | null | undefined): boolean => {
  const t = (text ?? "").replace(/\s+/g, " ").trim();
  if (!t) return false;
  // A "doesn't work" phrase is a fail whatever else is said, even beside "no longer".
  if (NOT_WORKING_PHRASE.test(t)) return true;
  if (NO_LONGER_WRONG.test(t)) return false;
  return STILL_WRONG.some((re) => re.test(t)) || stillShowsAProblem(t);
};

const PASS_WORDS = /\b(pass|passed|passes|passing|ok|done|yes|green)\b|[✓✔]/gi;

/**
 * BOS-2076: an after-merge criterion can only be checked once the work is live, so a "pass" on one given earlier
 * (BOS-1737 criterion 5 passed at review while Google knew none of the pages) is rewritten in the note to
 * "not yet checked". Only the pass words of the segments that carry an after-merge pass are touched, and a
 * rewrite is kept only when it leaves every other criterion's verdict as it was. A fail is never changed.
 * `held` lists the criteria whose pass was taken out; `note` is the note to store.
 */
export function holdEarlyAfterMergePasses(criteria: readonly Criterion[], note: string): { note: string; held: string[] } {
  const passing = (n: string) => readVerdicts(criteria, n).map((r) => r.verdict === "pass");
  const before = passing(note);
  const wanted = before.map((p, i) => p && isAfterMerge(criteria[i]!));
  if (!wanted.some(Boolean)) return { note, held: [] };
  const verdictsOf = (n: string) => readVerdicts(criteria, n).map((r) => r.verdict);
  const original = verdictsOf(note);
  let current = note;
  // Finest cut first (a comma piece, so "1 pass, 5 pass" only loses the 5), then the whole sentence.
  for (const cut of [/([.;\n,])/, /([.;\n])/]) {
    const pieces = current.split(cut);
    for (let p = 0; p < pieces.length; p += 2) {
      const piece = pieces[p]!;
      if (piece.search(PASS_WORDS) < 0 || CARD_LINE.test(piece.trim())) continue;
      const trial = [...pieces];
      trial[p] = piece.replace(PASS_WORDS, NOT_YET_CHECKED);
      const next = trial.join("");
      const v = verdictsOf(next);
      // Keep it when it takes out an after-merge pass and changes nothing else.
      const ok = v.every((x, i) => x === original[i] || (wanted[i] && x === null));
      const fewer = v.filter((x, i) => x === "pass" && wanted[i]).length < verdictsOf(current).filter((x, i) => x === "pass" && wanted[i]).length;
      if (ok && fewer) {
        current = next;
        pieces.splice(0, pieces.length, ...current.split(cut));
      }
    }
  }
  const after = verdictsOf(current);
  return { note: current, held: criteria.flatMap((c, i) => (wanted[i] && after[i] !== "pass" ? [criterionText(c)] : [])) };
}

/** The after-merge criteria with no verdict yet: what keeps a merged ticket open. */
export const unreportedAfterMerge = (criteria: readonly Criterion[], note: string | null | undefined): string[] => missingVerdicts(criteria, note, "after");

/** The after-merge criteria reported fail: a live check that failed, which gets a follow-up ticket (DR-009 #5, BOS-575). */
export const failedAfterMerge = (criteria: readonly Criterion[], note: string | null | undefined): string[] =>
  readVerdicts(criteria, note)
    .filter((r, i) => isAfterMerge(criteria[i]!) && r.verdict === "fail")
    .map((r) => r.criterion);

/**
 * BOS-3389: the after-merge fails a close opens a follow-up for, read by each criterion's latest verdict. The done gate
 * reads the note already on the ticket and the closing summary together, where a fail from either wins, so an older
 * fail (an owner's card, an earlier note) outvoted a pass the closing summary gave (BOS-3343). Here the summary's own
 * verdict counts when it gives one; only a criterion it says nothing about falls back to the combined reading.
 * `failed` gets a follow-up; `passedSince` were at fail earlier and are pass now, so they get none.
 */
export function latestAfterMergeFails(criteria: readonly Criterion[], earlier: string | null | undefined, latest: string | null | undefined): { failed: string[]; passedSince: string[] } {
  const now = readVerdicts(criteria, latest);
  const combined = readVerdicts(criteria, `${earlier ?? ""}\n${latest ?? ""}`);
  const failed: string[] = [];
  const passedSince: string[] = [];
  combined.forEach((r, i) => {
    if (!isAfterMerge(criteria[i]!) || r.verdict !== "fail") return;
    (now[i]!.verdict === "pass" ? passedSince : failed).push(r.criterion);
  });
  return { failed, passedSince };
}

/**
 * BOS-2599 (cock-ups G1): the criteria a hand-on (followUps) must carry into the follow-up ticket, unchanged. It is
 * every criterion still without a verdict (failed, or never reported: the outcome was lost when it was handed on, not
 * shown), as the stored form, so an after-merge mark goes with its text. `carry` lists the 1-based numbers a follow-up
 * named; it returns exactly those, or null when one isn't a criterion on the ticket or was already reported pass.
 */
export function carriedCriteria(criteria: readonly Criterion[], note: string | null | undefined, carry?: readonly number[]): Criterion[] | null {
  if (carry?.length) {
    const kept = criteria.filter((_, i) => carry.includes(i + 1));
    const reportedPass = readVerdicts(criteria, note).filter((r, i) => carry.includes(i + 1) && r.verdict === "pass").map((r) => `"${r.criterion}"`);
    if (kept.length !== new Set(carry).size || reportedPass.length) return null;
    return kept;
  }
  const verdicts = readVerdicts(criteria, note);
  return criteria.filter((_, i) => verdicts[i]!.verdict !== "pass");
}

/**
 * At merge (BOS-575): nothing can have failed on the live work yet, so a criterion still at fail when the
 * branch lands hasn't been shown, it has been put off ("3 fail: measured after merge, owner accepted").
 * It is carried over: marked after merge, and its stale fail dropped from the note (a fail always wins
 * in readVerdicts, so it would otherwise outvote the later pass). The passes are kept by number. Null when
 * no criterion is at fail, so the note is left exactly as it was.
 */
export function carryFailedOver(criteria: readonly Criterion[], note: string | null | undefined): { criteria: Criterion[]; carried: string[]; note: string } | null {
  const verdicts = readVerdicts(criteria, note);
  if (!verdicts.some((r) => r.verdict === "fail")) return null;
  const next = criteria.map((c, i): Criterion => (verdicts[i]!.verdict === "fail" ? { text: criterionText(c), after: "merge" } : c));
  const passed = verdicts.flatMap((r, i) => (r.verdict === "pass" ? [`${i + 1} pass`] : []));
  const put = verdicts.flatMap((r, i) => (r.verdict === "fail" ? [i + 1] : []));
  // No pass or fail word in the second sentence, so it can't be read as a verdict for any criterion.
  const rest = `Carried over at merge, to show now the work is live: criterion ${put.join(" and ")}`;
  return { criteria: next, carried: verdicts.filter((r) => r.verdict === "fail").map((r) => r.criterion), note: passed.length ? `${passed.join("; ")}. ${rest}` : rest };
}

/**
 * BOS-2643: a watch of a day or more, the fixed set of phrases that opens an after-merge criterion as its own check
 * ticket. A duration (a number, "one" to "fourteen", or "a"/"an", then day, week or hour; hours count only from 24) is a
 * watch only with watch wording around it: before it over, for, across, during, throughout, after (each optionally with
 * "the", "the first", "the next"), or "in the first"/"in the next"; or right after it on, after, of, live, running, later
 * or watch. So "over 3 days live", "a week after go-live", "for 48 hours" match, and "within 2 days", "for 12 hours" and
 * "older than 30 days" don't: a one-time reading stays on the build ticket.
 */
const WORD_NUMBERS: Record<string, number> = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14 };
const LONG_WATCH = new RegExp(
  "(\\b(?:(?:over|for|across|during|throughout|after)(?:\\s+the(?:\\s+(?:first|next))?)?|in\\s+the\\s+(?:first|next))\\s+)?" +
    `\\b(\\d{1,3}|${Object.keys(WORD_NUMBERS).join("|")})[\\s-]+(day|week|hour)s?\\b` +
    "(\\s+(?:on|after|of|live|running|later|watch)\\b)?",
  "gi",
);

/** BOS-2643: the phrase that makes a criterion's text a watch of a day or more, or null (see LONG_WATCH). */
export function longWatchPhrase(text: string): string | null {
  for (const m of text.matchAll(LONG_WATCH)) {
    if (!m[1] && !m[4]) continue;
    const n = WORD_NUMBERS[m[2]!.toLowerCase()] ?? Number(m[2]);
    if (m[3]!.toLowerCase() === "hour" && n < 24) continue;
    if (n < 1) continue;
    return m[0].trim();
  }
  return null;
}

/**
 * DR-080 (BOS-3108): the length in days of the longest watch phrase in a criterion's text (as longWatchPhrase reads them;
 * hours rounded up to whole days), or null when it names none. A duration watch ends this many days after go-live,
 * plus a day, so its assignee always has the whole length to report.
 */
export function longWatchDays(text: string): number | null {
  let most: number | null = null;
  for (const m of text.matchAll(LONG_WATCH)) {
    if (!m[1] && !m[4]) continue;
    const n = WORD_NUMBERS[m[2]!.toLowerCase()] ?? Number(m[2]);
    const unit = m[3]!.toLowerCase();
    if ((unit === "hour" && n < 24) || n < 1) continue;
    const days = unit === "week" ? n * 7 : unit === "hour" ? Math.ceil(n / 24) : n;
    most = most === null ? days : Math.max(most, days);
  }
  return most;
}

/**
 * BOS-2797: the one list of future events an after-merge criterion can wait on, which open it as its own check ticket
 * exactly like a duration (BOS-2663 "after the next beta release", BOS-974 "one real install", BOS-2778/2779 "on the
 * next real update" each sat open or bounced until split by hand). A single go-live reading ("the live page shows X",
 * "on the owner's host") is not an event: it is settled once the work is live, so it stays on the build ticket.
 * "the next release date/number/notes..." names a thing on a page, not an event, so it is left out.
 */
const EVENT_WATCH: readonly RegExp[] = [
  // the next release / beta release / weekly release / real server update / runner rebuild / install
  /\bthe\s+next\s+(?:(?:real|live|failed|published|public|beta|weekly|nightly|stable|full|routine|official|server|runner|host|image|app|boss\s+man)[\s-]+){0,3}(?:release|update|upgrade|install(?:ation)?|deploy(?:ment)?|rebuild|publish)s?\b(?![\s-]+(?:date|number|name|notes?|tag|version|button|time|card|link|field|list)\b)/i,
  // one real install, a real image install, another real update (from published images, on x86 and ARM...)
  /\b(?:one|a|another|two|three)\s+real\s+(?:[a-z0-9-]+\s+){0,2}?(?:install(?:ation)?|update|upgrade|release|deploy(?:ment)?)s?\b/i,
  // the first real stuck alert, first real update...
  /\b(?:the\s+)?first\s+real\s+[a-z][a-z-]*\b/i,
  // on the owner's device / machine / phone (their own hardware, at a time they choose)
  /\bon\s+(?:the\s+)?owner'?s\s+(?:own\s+)?(?:device|machine|phone|laptop|computer|tablet|browser)s?\b/i,
];

/** BOS-2797: the phrase that makes a criterion's text wait on a future event, or null (see EVENT_WATCH). */
export function eventWatchPhrase(text: string): string | null {
  for (const re of EVENT_WATCH) {
    const m = re.exec(text);
    if (m) return m[0].trim();
  }
  return null;
}

/** Words in an event phrase that don't change which event it is ("the next real update" is "the next update"). */
const EVENT_FILLER = new Set(["the", "a", "an", "one", "another", "real", "live", "published", "public", "official", "full", "routine", "boss", "man", "own"]);
const EVENT_NOUN: Record<string, string> = { releases: "release", updates: "update", upgrade: "update", upgrades: "update", installs: "install", installation: "install", installations: "install", deploys: "deploy", deployment: "deploy", deployments: "deploy", rebuilds: "rebuild", publishes: "publish" };

/**
 * BOS-2855: which event a criterion waits on, as a key two criteria share when one reading settles both, or null when
 * it waits on no event. A duration watch ("over 3 days live") gives null even when it also names an event: each one
 * starts at its own build's go-live, so two of them are never the same watch. The key is the EVENT_WATCH phrase without
 * filler words and plurals; "server" is dropped before "update", since an update here is a server update unless it says
 * runner, host, image or app.
 */
export function eventKey(text: string): string | null {
  if (longWatchPhrase(text)) return null;
  const phrase = eventWatchPhrase(text);
  if (!phrase) return null;
  const words = phrase
    .toLowerCase()
    .replace(/['’]/g, "")
    .split(/[\s-]+/)
    .filter((w) => w && !EVENT_FILLER.has(w))
    .map((w) => EVENT_NOUN[w] ?? w);
  return words.filter((w, i) => !(w === "server" && words[i + 1] === "update")).join(" ");
}

/**
 * BOS-2864: wordings of something no agent can read from the runner (it has no Docker daemon, no host logs, no
 * owner-only panel). An after-merge criterion that matches can never be reported, so it would sit in "Merged, watching"
 * for ever (8 of 49 on 27 Nov). Kept beside the event list: this is the other kind of criterion that can't finish.
 */
const RUNNER_BLIND: readonly RegExp[] = [
  // docker ps / docker logs / docker compose ps|logs / docker inspect|stats|exec
  /\bdocker(?:[\s-]+compose)?\s+(?:ps|logs|inspect|stats|exec|images)\b/i,
  // container logs, "in the container", "inside the container"
  /\bcontainer(?:'s)?\s+logs?\b/i,
  /\b(?:in|inside|from)\s+(?:the|a|that|each)\s+(?:[a-z-]+\s+){0,2}container\b/i,
  // the host's own logs: host logs, journal, journalctl, syslog
  /\b(?:host(?:'s)?|server(?:'s)?\s+host)\s+(?:own\s+)?(?:logs?|journal)\b/i,
  /\bjournalctl\b|\bsystemd\s+journal\b|\bsyslog\b/i,
  // "on the host" with a log or file read
  /\bon\s+the\s+(?:owner'?s\s+)?host\b[^.;]{0,80}?\b(?:logs?|log\s+file|file|journal|reads?|cat)\b/i,
  /\b(?:logs?|log\s+file|file|journal)\b[^.;]{0,60}?\bon\s+the\s+(?:owner'?s\s+)?host\b/i,
  // the owner's screen or panel, a host tool's own UI
  /\b(?:the\s+)?owner'?s\s+(?:own\s+)?(?:screen|panel|dashboard|display)\b/i,
  /\b(?:truenas|proxmox|portainer|unraid|synology)(?:'s)?\s+(?:ui|gui|web\s*ui|dashboard|panel|console|app\s+page)\b/i,
];

/** BOS-2864: the wording that makes a criterion unobservable from the runner, or null (see RUNNER_BLIND). */
export function runnerBlindPhrase(text: string): string | null {
  for (const re of RUNNER_BLIND) {
    const m = re.exec(text);
    if (m) return m[0].trim();
  }
  return null;
}

/** BOS-2864: tickets created before this moment are never refused at approve for an old runner-blind criterion. */
export const RUNNER_BLIND_FROM = "2026-11-28T00:00:00Z";

/** BOS-2864: the three ways out, in one sentence the refusals share. */
export const RUNNER_BLIND_WAYS = `Rewrite it as a test that runs before merge (CI can use a fake Docker), or add a fact clause "(fact: ...)" or a page clause "(page: https://example.com/path shows \\"words\\")" so Boss Man reads the result, or word it so an owner card stands in ("... or names one, with a card raised for it").`;

/**
 * BOS-2864: the refusal for an after-merge criterion that matches RUNNER_BLIND and says how it will be seen no other
 * way (no fact clause, no page clause, no card standing in), or null. A criterion checked before merge is not refused.
 */
export function runnerBlindRefusal(criteria: ReadonlyArray<Criterion>): string | null {
  const lines: string[] = [];
  for (const c of criteria) {
    if (!isAfterMerge(c)) continue;
    const text = criterionText(c);
    const phrase = runnerBlindPhrase(text);
    if (!phrase || factClauses(text).length || pageClauses(text).length || allowsCardInstead(text)) continue;
    lines.push(`"${text}" asks for something no agent can read from the runner ("${phrase}").`);
  }
  return lines.length ? `${lines.join("\n")}\nThe runner has no Docker, no host logs and no owner-only panel, so this could never be reported and the ticket would sit in "Merged, watching" for ever. Three ways out: ${RUNNER_BLIND_WAYS}` : null;
}

/** BOS-2864: the line the reviewer's context carries. */
export const RUNNER_BLIND_REVIEW_LINE = "Refuse a criterion the agent has no way to observe from the runner (docker ps, container or host logs, an owner-only panel) unless it has a fact clause, a page clause or an owner card standing in (BOS-2864).";

/**
 * BOS-3107: a usability criterion is judged before merge, by the reviewer's "Real use:" walk-through (DR-062). Its
 * built-in text says "a week on", so longWatchPhrase matched it as a watch of a day or more and every gated ticket
 * opened a check ticket that sat Blocked for 7 to 14 days (BOS-3028, BOS-3029, BOS-3031). Narrower than
 * isUsabilityCriterion on purpose: a hand-written criterion that opens with "Usability gate (applies to this ticket
 * too):" against a real host still gets its own check.
 */
const BUILT_IN_USABILITY_RE = /^\s*usability gate:(?=[^.]{0,40}\bdeliver(s)?\b|\s*it delivers its value in real use\b)[^.]*\bin real use\b[^.]*\bday 1\b[^.]*\ba week on\b/i;

/** BOS-2643 + BOS-2797: the phrase that opens an after-merge criterion as its own check ticket (a long watch or a future event), or null. */
export const watchPhrase = (text: string): string | null => (BUILT_IN_USABILITY_RE.test(text) ? null : (longWatchPhrase(text) ?? eventWatchPhrase(text)));

/** BOS-2643: 0-based indexes of the after-merge criteria that name a watch of a day or more, or (BOS-2797) a future event. */
export const longWatchIndexes = (criteria: readonly Criterion[]): number[] => criteria.flatMap((c, i) => (isAfterMerge(c) && watchPhrase(criterionText(c)) ? [i] : []));

/** Words that mean a check can only be settled once the work is live, not in a review. */
const LIVE = /\b(after (the )?merg(?:e|ing)|once (it'?s |it is )?(merged|live|deployed|in production)|post-?merge|standby window|live deploy|on a real host|on the (real|production) host|on your (own )?(host|machine|server)|on the (owner'?s )?(host|machine|server))\b/i;

/**
 * BOS-2927: a criterion that can only be settled on live work: marked after merge, or worded as a watch, a future event
 * or a live-host check. A follow-up carrying one gets it as an after-merge criterion tied to a check ticket, never as a
 * before-merge criterion of its own.
 */
export const needsLiveCheck = (c: Criterion): boolean => isAfterMerge(c) || !!watchPhrase(criterionText(c)) || LIVE.test(criterionText(c));

/**
 * The warning the author sees when a criterion reads like a live check but isn't marked after merge:
 * it doesn't refuse anything, so an old ticket is never held up. Empty means nothing to warn about.
 */
export function afterMergeLint(criteria: readonly Criterion[]): string {
  const loose = criteria.filter((c) => !isAfterMerge(c) && LIVE.test(criterionText(c)));
  const parts: string[] = [];
  if (loose.length) {
    const names = loose.map((c) => `"${criterionText(c)}"`).join(", ");
    const them = loose.length === 1 ? "it" : "them";
    parts.push(`${names} can only be checked once the work is live: mark ${them} "on a real host" so reviewers don't fail the ticket on ${them}. This is a warning only.`);
  }
  // BOS-1586: an after-merge criterion about something the host reports needs the clause the server checks.
  const unclaused = criteria.filter((c) => isAfterMerge(c) && namesHostFact(criterionText(c)) && !factClauses(criterionText(c)).length);
  if (unclaused.length) {
    const names = unclaused.map((c) => `"${criterionText(c)}"`).join(", ");
    parts.push(`${names} names something the host reports, but has no fact clause, so the ticket could close on a "pass" while the host still shows it failing. Add one to the criterion, e.g. "(fact: repo.probe = ok)" or "(fact: no failing check)": the ticket then closes only when the host's newest report taken after it went live agrees. This is a warning only.`);
  }
  // R37: an after-merge criterion about a live page needs the page clause the done move checks.
  const pageless = criteria.filter((c) => isAfterMerge(c) && namesPage(criterionText(c)) && !pageClauses(criterionText(c)).length);
  if (pageless.length) {
    const names = pageless.map((c) => `"${criterionText(c)}"`).join(", ");
    parts.push(`${names} is about a live page but has no page clause: add (page: https://example.com/path shows "words only the working page shows") or this can close on a status code. With it, a pass must cite a screenshot attached after go-live and quote those words. This is a warning only.`);
  }
  return parts.join("\n");
}

/** A criterion that lets a raised card stand in for the check ("... or names one ... with a card raised for it"). */
export const allowsCardInstead = (text: string): boolean => /\bor\b[^.]*\bcard\b/i.test(text.replace(/\(\s*fact\s*:[^)]*\)/gi, ""));
/** A real staging environment, not git's "staging area" or "staged changes" (BOS-1473). */
const STAGING = /\b(?:on|to|in|against|at|via|the)\s+(?:the\s+)?staging\b(?!\s+(?:area|index|changes|files?|directory))|\bstaging\s+(?:environment|server|host|target|deploy(?:ment)?|site|instance)\b/i;

/** Whether a text names a staging environment (as opposed to git's staging area). */
export const namesStaging = (s: string): boolean => STAGING.test(s);

/**
 * The warning when a criterion or the ticket text names staging in a project nothing can reach staging in
 * (BOS-1473). Warning only; empty means nothing to say.
 */
export function stagingLint(texts: readonly string[]): string {
  const hit = texts.filter(namesStaging);
  if (!hit.length) return "";
  const names = hit.map((t) => `"${t.length > 80 ? `${t.slice(0, 77)}...` : t}"`).join(", ");
  return `${names} names staging, but this project has no staging target an agent can reach, so a check there can't be run and the ticket would sit in Blocked. Word it for what can be checked (the merge check, or "on a real host" after merge). This is a warning only.`;
}
/**
 * The criteria a stuck review could move to "after the merge" (BOS-422): what the reviewers' words fail, when every one
 * of those reads like a live check (see afterMergeLint) and there is nothing else to fix. Empty when a review has a line
 * comment, fails nothing we can name, or fails any criterion that must hold before merge.
 */
export function movableFailures(criteria: readonly Criterion[], comments: readonly unknown[], reviewText: string): string[] {
  if (comments.length) return [];
  const failed = readVerdicts(criteria, reviewText).flatMap((r, i) => (r.verdict === "fail" ? [criteria[i]!] : []));
  if (!failed.length || failed.some((c) => isAfterMerge(c) || !LIVE.test(criterionText(c)))) return [];
  return failed.map(criterionText);
}
