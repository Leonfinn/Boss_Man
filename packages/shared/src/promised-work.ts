// BOS-3550: does a piece of text promise follow-up work later ("I'll make sure...", "a follow-up will...", "I'll raise...")?
// The server holds a CEO reply that does, until the same run created or named a ticket for it. This is wording-based
// on purpose and will miss some phrasings: the hold message names the rule, so the writer learns it, and the catch
// rate was measured on past replies (see the ticket). Pure: no clock, no I/O.

/** Verbs that, after "I'll" or "we will", mean work is left for later (not "I'll answer that now"). */
const WORK_VERB =
  "(?:make\\s+sure|ensure|see\\s+(?:to\\s+it|that)|file|raise|create|open|log|write\\s+(?:up|a)|draft|set\\s+up|follow\\s*-?\\s*up|chase|look\\s+into|investigate|fix|sort(?:\\s+out)?|schedule|put\\s+(?:a|together)|track|arrange|escalate|take\\s+care\\s+of|get\\s+back\\s+to|come\\s+back\\s+to|circle\\s+back|revisit|(?:get|have)\\s+(?:it|this|that|them|these|those)\\s+(?:done|fixed|sorted|filed|raised|created|handled|looked))\\b";

/** I'll / I will / we'll / I'm going to / I plan to, then up to two filler words, then a work verb. */
const FIRST_PERSON_PROMISE = new RegExp(
  `\\b(?:I|we)(?:'ll|\\s+will|\\s+shall|\\s+am\\s+going\\s+to|'m\\s+going\\s+to|\\s+are\\s+going\\s+to|'re\\s+going\\s+to|\\s+plan\\s+to|\\s+intend\\s+to|\\s+promise\\s+to)\\s+(?:(?:also|then|now|next|definitely|personally|just|still|soon|today|tomorrow)\\s+){0,2}${WORK_VERB}`,
  "i",
);

/**
 * Verbs that promise work only when the sentence also says when ("I'll set X to repeat at 08:00", "I'll work through them
 * next"). On their own they are usually something done in the same message ("I'll update the note now").
 */
const TIMED_VERB = "(?:set|clear|update|add|reopen|send|prepare|ask|tell|apply|move|write|run|work\\s+through|put\\s+in|go\\s+through|pick\\s+up|take\\s+(?:it|this|that)\\s+on)\\b";
const FIRST_PERSON_WILL = "\\b(?:I|we)(?:'ll|\\s+will|\\s+shall|\\s+am\\s+going\\s+to|'m\\s+going\\s+to)\\s+(?:(?:also|then|now|just|still|definitely)\\s+)?";
const LATER_WORD = /\b(?:next|later|tomorrow|tonight|then|once|after|before|from\s+there|at\s+(?:about\s+)?\d{1,2}[:.]\d{2}|by\s+\d{1,2}[:.]\d{2}|by\s+(?:mon|tues|wednes|thurs|fri|satur|sun)day|on\s+\d{1,2}\s+[A-Za-z]+|in\s+(?:an?|\d+)\s+(?:hour|minute|day)s?)\b/i;
const TIMED_PROMISE = new RegExp(`${FIRST_PERSON_WILL}${TIMED_VERB}`, "i");

/** Handing work to someone: "I'll give this one to Zebedee", "I'll pass that request to Moony". */
const HAND_OVER = /\b(?:I|we)(?:'ll|\s+will)\s+(?:give|hand|pass)\s+(?:this|that|it|them|these|those|the)\b[^.!?\n]{0,40}\bto\b/i;

/** "My next main run will ...", "the next chapter will ..." (the writer's own later run). */
const NEXT_RUN_WILL = /\b(?:my|the|his|her|their)\s+next\s+(?:\w+\s+){0,2}(?:run|chapter|turn|session)\s+will\b/i;

/** A list introduction: "At 08:00 UTC I will:", "From there he will:". The steps follow on their own lines. */
const LIST_INTRO = /\b(?:I|we|he|she|they)(?:'ll|\s+will):\s*$/i;

/** "a follow-up (ticket) will be ...", "follow-ups are going to ...", "will follow up". */
const FOLLOW_UP_WILL = /\bfollow\s*-?\s*ups?\b[^.!?\n]{0,40}\b(?:will|'ll|is\s+going\s+to|are\s+going\s+to|is\s+to|are\s+to|shall)\b|\b(?:will|going\s+to)\s+follow\s*-?\s*up\b/i;

/** "... will be filed / raised / created ...". */
const WILL_BE_DONE = /\b(?:will|is\s+going\s+to|are\s+going\s+to|is\s+to|are\s+to)\s+be\s+(?:filed|raised|created|opened|logged|tracked|fixed|written\s+up|scheduled|queued|sorted|handled|followed\s+up)\b/i;

/** An offer or a condition on the reader is not a promise: "if you want, I'll file it", "want me to raise it?". */
const OFFER = /\b(?:if\s+you(?:'d|\s+would)?\s+(?:like|want|prefer|wish|say)|should\s+you|unless|want\s+me\s+to|shall\s+I|would\s+you\s+like|do\s+you\s+want|let\s+me\s+know\s+if)\b/i;

/** The text with what is not the writer's own commitment taken out: code, quoted lines and quoted words. */
function ownWords(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`\n]*`/g, " ")
    .split("\n")
    .filter((line) => !/^\s*>/.test(line))
    .join("\n")
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/"[^"\n]*"/g, " ");
}

/**
 * The first sentence of `text` that promises follow-up work, or null. A sentence that is a question, an offer
 * ("if you want, I'll ...") or a past-tense report ("I've filed ...") is not a promise. The sentence comes back
 * cut to 200 characters so a hold message can quote it.
 */
export function promisesFollowUp(text: string): string | null {
  const sentences = ownWords(text)
    .split(/(?<=[.!?])\s+|[\n;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  for (const s of sentences) {
    if (s.endsWith("?") || OFFER.test(s)) continue;
    const promises =
      FIRST_PERSON_PROMISE.test(s) || FOLLOW_UP_WILL.test(s) || WILL_BE_DONE.test(s) || HAND_OVER.test(s) || NEXT_RUN_WILL.test(s) || LIST_INTRO.test(s) ||
      (TIMED_PROMISE.test(s) && LATER_WORD.test(s));
    if (promises) return s.length > 200 ? `${s.slice(0, 197)}...` : s;
  }
  return null;
}
