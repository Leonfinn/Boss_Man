// BOS-3866: a message in the owner chat that the owner didn't ask for (a finished-ticket report, a
// "X checked what you sent" relay, Boss Man's own "your answer is in" line, a CEO correction) is pushed
// to their phone through ntfy, so they don't have to sit watching the chat. Messages within two minutes
// batch into one push, and quiet hours hold them until they end. The chat post itself never depends on
// a push: this sweep runs apart, and a push ntfy refuses or doesn't answer is tried again with longer pauses.
import { and, asc, eq, inArray, isNull, ne } from "drizzle-orm";
import { inQuietHours, type QuietHours } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { agents, ownerChatMessages } from "../db/schema.js";
import type { NotifyInput, NotifySettings } from "./notifications.js";
import {
  checkPushCoverage,
  matchesSecurityEmergencyPattern,
  opensWithSecurity,
  opensWithSecurityAlert,
  recordHeldPush,
} from "./push-coverage.js";

/** Several unprompted messages this close together become one push (the ticket's ~2 minutes). */
export const CHAT_BATCH_MS = 2 * 60_000;
/** How many messages one sweep reads, so a long backlog can't hold a request open. */
export const CHAT_SWEEP_MAX = 500;
/** Minutes to wait after each failed try at a push; the last one repeats. */
const RETRY_MINUTES = [1, 5, 15, 30, 60];
/** Failed tries (about a day of them) before the batch goes to the feed instead. */
export const CHAT_PUSH_MAX_TRIES = 28;
/** Held hours for chat pushes when the owner set no quiet hours of their own (the shipped default is none). */
const DEFAULT_CHAT_QUIET = { start: "00:00", end: "08:00" };
/** A message that opens with "Urgent" goes through quiet hours. A mention further in ("nothing urgent") does not. */
const OPENS_URGENT = /^[\s*_#>-]*(?:boss man:)?[\s*_]*urgent\b/i;
/**
 * A message that opens with "Urgent", opens with a "Security:" / "Security —" / "Security!" alert, or matches a
 * security-emergency pattern breaks through quiet hours and batching. Routine lines that merely start with "Security"
 * (e.g. "Security review of BOS-42 passed") still skip coverage holds via opensWithSecurity without waking quiet hours (BOS-4266).
 */
const isPriorityChat = (text: string) =>
  OPENS_URGENT.test(firstLine(text)) || opensWithSecurityAlert(text) || matchesSecurityEmergencyPattern(text);

type ChatMessage = {
  id: string;
  companyId: string;
  agentId: string | null;
  text: string;
  runId: string | null;
  createdAt: Date;
};

/** The first non-empty line of a message, which is what the push says. */
export function firstLine(text: string): string {
  return text.split("\n").map((line) => line.trim()).find(Boolean) ?? "";
}

export function chatPushService(
  db: Db,
  deps: {
    notes: {
      getSettings: () => Promise<NotifySettings>;
      pushPlain: (n: { title: string; body: string; link: string }) => Promise<boolean>;
      notify: (input: NotifyInput) => Promise<unknown>;
    };
    /** The owner's quiet hours, read from Settings. Null: they set none, so the default window applies. */
    quietHours: () => Promise<QuietHours | null>;
    /** The time zone the default window is read in. */
    timeZone: string;
    now?: () => Date;
    log?: (msg: string) => void;
  },
) {
  const now = deps.now ?? (() => new Date());

  const markHandled = (ids: string[]) =>
    ids.length ? db.update(ownerChatMessages).set({ pushHandledAt: now() }).where(inArray(ownerChatMessages.id, ids)) : Promise.resolve();

  const linkOf = (companyId: string, agentId: string | null) => (agentId ? `#/chat/${companyId}/${agentId}` : `#/chat/${companyId}`);

  async function nameOf(companyId: string, agentId: string | null): Promise<string> {
    if (!agentId) return "Boss Man";
    const [a] = await db.select({ name: agents.name }).from(agents).where(and(eq(agents.id, agentId), eq(agents.companyId, companyId)));
    return a?.name ?? "Boss Man";
  }

  // shortcut: failed pushes by chat, lost on restart, harmless because the messages stay unmarked and the tries start again.
  const failed = new Map<string, { tries: number; nextAt: number; urgentId: string | undefined }>();

  return {
    /**
     * Handles every non-owner chat message not yet dealt with: a reply to an owner message in its own run is
     * marked and never pushed; anything else is pushed as one batch per company and agent once it is two
     * minutes old (or held while the owner's quiet hours run). Returns what it did, for tests and logs.
     */
    async sweep(): Promise<{ pushed: number; held: number; skipped: number; suppressed: number }> {
      const t = now();
      const rows = (await db
        .select({ id: ownerChatMessages.id, companyId: ownerChatMessages.companyId, agentId: ownerChatMessages.agentId, text: ownerChatMessages.text, runId: ownerChatMessages.runId, createdAt: ownerChatMessages.createdAt })
        .from(ownerChatMessages)
        .where(and(ne(ownerChatMessages.role, "owner"), isNull(ownerChatMessages.pushHandledAt)))
        .orderBy(asc(ownerChatMessages.createdAt), asc(ownerChatMessages.id))
        .limit(CHAT_SWEEP_MAX)) as ChatMessage[];
      if (!rows.length) return { pushed: 0, held: 0, skipped: 0, suppressed: 0 };

      // A run that claimed an owner message was answering it, so what it says from then on is a reply, not news.
      // What it said before a message passed into it mid-run (BOS-3656) is not.
      const runIds = [...new Set(rows.map((r) => r.runId).filter((id): id is string => !!id))];
      const askedAt = new Map<string, number>();
      if (runIds.length) {
        const owned = await db
          .select({ runId: ownerChatMessages.runId, createdAt: ownerChatMessages.createdAt })
          .from(ownerChatMessages)
          .where(and(inArray(ownerChatMessages.runId, runIds), eq(ownerChatMessages.role, "owner")));
        for (const o of owned) if (o.runId) askedAt.set(o.runId, Math.min(o.createdAt.getTime(), askedAt.get(o.runId) ?? Infinity));
      }

      const isReply = (r: ChatMessage) => !!r.runId && r.createdAt.getTime() >= (askedAt.get(r.runId) ?? Infinity);
      const skippedIds = rows.filter(isReply).map((r) => r.id);
      const pending = rows.filter((r) => !isReply(r));
      await markHandled(skippedIds);

      const groups = new Map<string, ChatMessage[]>();
      for (const r of pending) {
        const key = `${r.companyId}\u0000${r.agentId ?? ""}`;
        const group = groups.get(key);
        if (group) group.push(r);
        else groups.set(key, [r]);
      }

      const quiet = (await deps.quietHours()) ?? { ...DEFAULT_CHAT_QUIET, timeZone: deps.timeZone };
      const holding = inQuietHours(t, quiet);
      let pushed = 0;
      let held = 0;
      let suppressed = 0;
      for (const [key, group] of groups) {
        const first = group[0]!;
        const urgent = group.findLast((r) => isPriorityChat(r.text));
        if (holding && !urgent) {
          held += group.length;
          continue;
        }
        if (!urgent && t.getTime() < first.createdAt.getTime() + CHAT_BATCH_MS) {
          held += group.length;
          continue;
        }
        const before = failed.get(key);
        // A newly urgent message doesn't wait out the pause.
        if (before && t.getTime() < before.nextAt && before.urgentId === urgent?.id) {
          held += group.length;
          continue;
        }
        try {
          const s = await deps.notes.getSettings();
          let activeGroup = group;
          // BOS-4266: before sending an ntfy push, hold any message whose subject is already covered by an open owner
          // card on the same ticket or by an active known-cause hold (GitHub CI pause or shared gate-fault card).
          // The chat message stays posted; it is logged as held and marked handled so it isn't pushed.
          if (s.ntfy) {
            const uncovered: ChatMessage[] = [];
            const coveredIds: string[] = [];
            for (const msg of group) {
              // BOS-4266: owner chat has no reply channel, so a message whose first line opens with "Security" is never held.
              const match = opensWithSecurity(msg.text)
                ? null
                : await checkPushCoverage(db, { companyId: msg.companyId, subject: firstLine(msg.text), text: msg.text, now: t }).catch((err) => {
                    deps.log?.(`chat push coverage check failed: ${(err as Error).message}`);
                    return null;
                  });
              if (match) {
                coveredIds.push(msg.id);
                suppressed++;
                const headline = firstLine(msg.text) || "Owner chat message";
                deps.log?.(`chat push held (${match.reason}): ${headline}`);
                await recordHeldPush(db, {
                  companyId: msg.companyId,
                  source: "chat_push",
                  match,
                  title: headline,
                  agentId: msg.agentId,
                  chatMessageId: msg.id,
                  now: t,
                });
              } else {
                uncovered.push(msg);
              }
            }
            await markHandled(coveredIds);
            if (!uncovered.length) {
              failed.delete(key);
              continue;
            }
            activeGroup = uncovered;
            // Re-check quiet hours and batch window if the only urgent message in the batch was held.
            const remainingUrgent = activeGroup.findLast((r) => isPriorityChat(r.text));
            if ((holding && !remainingUrgent) || (!remainingUrgent && t.getTime() < activeGroup[0]!.createdAt.getTime() + CHAT_BATCH_MS)) {
              held += activeGroup.length;
              continue;
            }
          }
          const activeUrgent = activeGroup.findLast((r) => isPriorityChat(r.text));
          const name = await nameOf(first.companyId, first.agentId);
          const title = activeGroup.length === 1 ? `New message from ${name}` : `${activeGroup.length} new messages from ${name}`;
          // The urgent line is quoted when there is one, so a push in quiet hours shows why it came.
          const body = firstLine((activeUrgent ?? activeGroup[activeGroup.length - 1]!).text) || "Open Boss Man to read it.";
          const link = linkOf(first.companyId, first.agentId);
          // No agentId: chat notices must not use up the agent's hourly cap and turn its next page into a note.
          const flag = () => deps.notes.notify({ companyId: first.companyId, level: "flag", title, body, link });
          // No ntfy set up: the existing browser notification (a flag in the feed) is the fallback.
          if (!s.ntfy) await flag();
          // pushPlain doesn't throw: false means ntfy refused or didn't answer, and it has logged why.
          if (!s.ntfy || (await deps.notes.pushPlain({ title, body, link }))) {
            pushed++;
          } else {
            const tries = (before?.tries ?? 0) + 1;
            if (tries < CHAT_PUSH_MAX_TRIES) {
              const minutes = RETRY_MINUTES[Math.min(tries, RETRY_MINUTES.length) - 1]!;
              failed.set(key, { tries, nextAt: t.getTime() + minutes * 60_000, urgentId: activeUrgent?.id });
              held += activeGroup.length;
              continue;
            }
            deps.log?.(`chat push given up after ${tries} tries; flagged in the feed instead`);
            await flag();
          }
          failed.delete(key);
          await markHandled(activeGroup.map((r) => r.id));
        } catch (err) {
          // Leave it unmarked: the next sweep tries again. A push must never stop the chat message being posted.
          deps.log?.(`chat push failed: ${(err as Error).message}`);
        }
      }
      return { pushed, held, skipped: skippedIds.length, suppressed };
    },
  };
}
