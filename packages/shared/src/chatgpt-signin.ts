// BOS-4885: signing in with ChatGPT. The runner alone holds the login (apps/runner/src/chatgpt-signin.ts); the server and the
// Funding page know only a state, a reason code and the account's email. Everything the owner reads about it is written here,
// once, from fixed codes: OpenAI's own reply text, a token, a one-time code or a link never becomes part of a message.
import { z } from "zod";

/** The longest pasted address the page, the server and the runner take. */
export const CHATGPT_CALLBACK_MAX = 8000;

/**
 * signed_out: nobody has signed in here, or the login was removed on purpose. signed_in: a working login is saved.
 * sign_in_again: there was a login and it stopped working; only the owner can put it right.
 */
export const CHATGPT_STATES = ["signed_out", "signed_in", "sign_in_again"] as const;
export type ChatgptState = (typeof CHATGPT_STATES)[number];

/** Why the state is what it is, or what is wrong while it stays signed in. */
export const CHATGPT_REASONS = ["unreachable", "refused", "disk", "expired", "cut_off", "permission", "damaged", "fence_off", "no_fence"] as const;
export type ChatgptReason = (typeof CHATGPT_REASONS)[number];

/** Each reason in the owner's words. Read on Settings → Funding and on the card that asks the owner to sign in again. */
export const CHATGPT_REASON_WORDS: Record<ChatgptReason, string> = {
  unreachable: "The runner couldn't reach OpenAI to renew the sign-in. The sign-in is kept and the runner keeps trying.",
  refused: "OpenAI answered the renewal with an error that isn't about your sign-in. The sign-in is kept and the runner keeps trying.",
  disk: "The runner couldn't save the renewed sign-in to its disk. It keeps trying. Free some space on the runner's disk; if the runner restarts before it can save, you may have to sign in again.",
  expired: "OpenAI ended this sign-in, so it can't be renewed.",
  cut_off: "Renewing the sign-in was cut off part-way, when the runner stopped or lost its connection, and OpenAI no longer accepts the old one.",
  permission: "OpenAI no longer lets Boss Man use your ChatGPT plan with this sign-in.",
  damaged: "The runner couldn't read its saved sign-in.",
  fence_off: "The runner removed the sign-in because the agent fence is off, and an agent outside the fence could read it.",
  no_fence: "The runner removed the sign-in because this computer can't fence agents, and work outside the fence could read it.",
};

/** What one reading from a runner says. Strict on the wire: a field that isn't named here is refused, so no token can ride along. */
export const ChatgptReading = z
  .object({
    type: z.literal("runner.chatgpt"),
    state: z.enum(CHATGPT_STATES),
    reason: z.enum(CHATGPT_REASONS).nullable(),
    /** The email OpenAI gave for the signed-in account; null when signed out. */
    email: z.string().max(320).nullable(),
    /** When the owner said agents may use the plan while the owner is away. */
    consentAt: z.string().max(40).nullable(),
    /** When OpenAI last accepted this sign-in (signing in counts, and so does each renewal). */
    renewedAt: z.string().max(40).nullable(),
    readAt: z.string().max(40),
    /** The login was removed on purpose (Disconnect, or the fence turned off), so "signed out" is no lapse. */
    ownerSignedOut: z.boolean().optional(),
  })
  .strict();
export type ChatgptReading = z.infer<typeof ChatgptReading>;

/** What the server keeps of a runner's last reading. `lost`: the runner was signed in and then had no saved login any more. */
export type ChatgptSaved = Omit<ChatgptReading, "type"> & { lost?: boolean };
export const CHATGPT_LOST = "The runner no longer has its saved sign-in.";

/** Why a runner can't sign in right now, known before the owner tries. */
export type ChatgptBlocked = "offline" | "old_runner" | "fence_off" | "no_fence";

/** One company's runner on the ChatGPT part of an account's card. */
export type ChatgptRunner = {
  companyId: string;
  companyName: string;
  state: ChatgptState;
  /** What the owner reads about the state; null when there is nothing to say. */
  words: string | null;
  email: string | null;
  consentAt: string | null;
  renewedAt: string | null;
  readAt: string | null;
  /** This runner is signed in for another account, by name; it holds one sign-in at a time. */
  otherAccount: string | null;
  blocked: ChatgptBlocked | null;
};

/** Everything that can stop a sign-in, a check or a hand-out, in the owner's words. */
export const CHATGPT_ERRORS = {
  no_fence: "This computer can't fence agents, so an agent could read your ChatGPT sign-in. Boss Man won't keep it here. Settings → Permissions says what the fence needs.",
  unfenced_run: "An agent is working outside the fence right now, so your ChatGPT sign-in can't be saved safely. Try again when its run has ended.",
  not_started: "There is no sign-in waiting. Press Continue with ChatGPT to get a new link.",
  link_expired: "That sign-in link is more than 15 minutes old. Press Continue with ChatGPT to get a new one.",
  not_the_address: "That isn't the address ChatGPT sent you to. Copy the whole address from the browser's address bar: it starts with http://127.0.0.1 and has /auth/callback in it.",
  other_link: "That address belongs to a different sign-in link. Use the newest link, or press Continue with ChatGPT to get a new one.",
  declined: "You chose not to connect Boss Man on ChatGPT's page, so nothing was saved. Press Continue with ChatGPT to try again.",
  openai_said_no: "ChatGPT's page ended the sign-in with an error, so nothing was saved. Press Continue with ChatGPT to try again.",
  not_registered: "ChatGPT didn't finish setting Boss Man up for your account, so nothing was saved. Press Continue with ChatGPT to try again.",
  code_refused: "OpenAI didn't accept that address: it may have been used already or be too old. Press Continue with ChatGPT to get a new link.",
  bad_answer: "OpenAI's answer couldn't be checked, so nothing was saved. Press Continue with ChatGPT to try again.",
  other_account: "That is a different ChatGPT account from the one you used before, so nothing was saved. Sign in with the first account, or press Use a different account.",
  no_permission: "ChatGPT didn't give Boss Man permission to use your plan, so nothing was saved. Try again and leave every permission on.",
  unreachable: "The runner couldn't reach OpenAI. Check the runner's internet connection, then press Finish sign-in again.",
  disk: "The runner couldn't save the sign-in to its disk. Free some space on the runner's disk, then try again.",
  signed_out: "Nobody is signed in with ChatGPT on this runner.",
  sign_in_again: "The ChatGPT sign-in stopped working. Sign in again in Settings → Funding.",
  try_later: "The ChatGPT sign-in can't be renewed right now. The runner keeps trying.",
  not_removed: "The runner couldn't remove your ChatGPT sign-in from its disk. Check the runner's disk, then press Disconnect again.",
} as const;
export type ChatgptError = keyof typeof CHATGPT_ERRORS;

/** Before the fence is turned off, wherever that can be chosen. */
export const CHATGPT_FENCE_OFF_WARNING = "If you signed in with ChatGPT, this also signs you out: the runner removes the sign-in before an agent works outside the fence.";
/** Where the owner reads that agent work is held because the runner can't fence: chat still runs there, outside the fence. */
export const CHAT_OUTSIDE_FENCE = "Chat with the CEO still works, but outside the fence: if you signed in with ChatGPT, your next chat signs you out.";
/** A run outside the fence that ended before it began, because the sign-in is still on the disk. */
export const CHATGPT_NOT_REMOVED =
  "This run didn't start: it works outside the agent fence, where an agent could read your ChatGPT sign-in, and the runner couldn't remove the sign-in from its disk first. Check the runner's disk, then press Disconnect in Settings → Funding.";
export const CHATGPT_BLOCKED_WORDS: Record<ChatgptBlocked, string> = {
  offline: "The runner is offline. Try again once it is connected.",
  old_runner: "The runner is too old to sign in with ChatGPT: update it from Settings → Server and runner → Updates → Build and update runners.",
  fence_off: "The agent fence is off, so an agent could read your ChatGPT sign-in. Turn the fence on in Settings → Permissions, then sign in.",
  no_fence: CHATGPT_ERRORS.no_fence,
};
export const CHATGPT_USAGE_URL = "https://chatgpt.com/settings/usage";
/** Where the owner removes Boss Man's access at OpenAI by hand. */
export const CHATGPT_REVOKE_BY_HAND = "OpenAI couldn't be told, so also remove Boss Man's access in ChatGPT's own settings.";

// BOS-4886: running Codex agents on the owner's ChatGPT plan.
/** Dedicated env var for the 1-hour OAuth access token (never ACCESS_TOKEN, which could collide with a project secret). */
export const CHATGPT_PLAN_ENV_NAME = "CHATGPT_PLAN_ACCESS_TOKEN";
/** Codex custom model_provider id for Sign in with ChatGPT (OpenAI's documented codex-app-server setup). */
export const CHATGPT_PLAN_PROVIDER_ID = "openai_chatgpt_plan";
/** Documented OpenAI Responses API base URL for Sign in with ChatGPT. */
export const CHATGPT_PLAN_BASE_URL = "https://api.openai.com/v1";
/** Plain run-feed message and end reason when a plan-funded Codex run stops cleanly before its 1-hour access token lapses. */
export const CHATGPT_TOKEN_EXPIRED_STOP = "The ChatGPT plan sign-in's one-hour pass ran out; Boss Man is continuing with a fresh one.";
/** Prefix for a ChatGPT plan run that could not start or continue because the runner has no working ChatGPT sign-in. */
export const CHATGPT_SIGNIN_NEEDED = "ChatGPT sign-in needed:";
/** Prefix for a ChatGPT plan run whose token renewal failed transiently (e.g. OpenAI unreachable); retried with backoff, not sign-in loss. */
export const CHATGPT_RENEWAL_WAIT = "ChatGPT token renewal waiting:";
/** Prefix for a ChatGPT plan run that hit a usage limit (429 / quota / usage limit), paused without switching to a paid key. */
export const CHATGPT_PLAN_USAGE_LIMIT_PREFIX = "The ChatGPT plan hit its usage limit";
/** Prefix for a ChatGPT plan run that hit an OpenAI rate limit or concurrent-run refusal (429); queued to retry briefly without switching to a paid key. */
export const CHATGPT_PLAN_RATE_LIMIT_PREFIX = "The ChatGPT plan was rate-limited";
/** Prefix for a ChatGPT plan run refused by OpenAI (e.g. 403 Forbidden), reported plainly without switching to a paid key. */
export const CHATGPT_PLAN_REFUSED_PREFIX = "OpenAI refused this ChatGPT plan request";
/** Held reason when the company's runner predates BOS-4886 and cannot supply the ChatGPT plan access token. */
export const CHATGPT_PLAN_OLD_RUNNER =
  "The runner is too old to run agents on your ChatGPT plan: update it from Settings → Server and runner → Updates → Build and update runners.";
/** Held reason when an engagement ticket tries to run on the ChatGPT plan (OpenAI terms: another user's/company's work may not use the plan). */
export const CHATGPT_PLAN_FORBIDDEN_ENGAGEMENT =
  "ChatGPT plan cannot pay for another company's engagement work. Move the agent to an API key or another account to run this work.";
/** Held reason when a portal visitor's feedback wake tries to run on the ChatGPT plan (OpenAI terms: another user's activity may not use the plan). */
export const CHATGPT_PLAN_FORBIDDEN_PORTAL =
  "ChatGPT plan cannot pay for a portal visitor's feedback work. Move the agent to an API key or another account to triage portal feedback.";

/**
 * Shared rule (BOS-4886): work for another company's engagement or a portal visitor is never paid from the owner's ChatGPT plan.
 * Used by both the scheduler and tests so there is one decision.
 */
export function chatgptPlanForbidsWork(input: {
  engagementId?: string | null;
  isPortalFeedback?: boolean;
}): { forbidden: false } | { forbidden: true; kind: "engagement" | "portal"; reason: string } {
  if (input.engagementId) return { forbidden: true, kind: "engagement", reason: CHATGPT_PLAN_FORBIDDEN_ENGAGEMENT };
  if (input.isPortalFeedback) return { forbidden: true, kind: "portal", reason: CHATGPT_PLAN_FORBIDDEN_PORTAL };
  return { forbidden: false };
}
