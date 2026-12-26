// BOS-3767 (plain-words sweep part 2, P1): the nine sentences the owner reads on Settings → Updates about a switch back, the
// wrong release or a move that was not started. Each test names the old sentence, which must be gone, and the new one, which
// must be there; the whole set is checked for "standby", "leads", "step down", a number of ours, a path of ours and a raw error
// code, and each message must end with a step or "Nothing is needed from you". Pure calls only: no Docker, network or disk.
import { describe, expect, it } from "vitest";
import { PLAIN_MESSAGES, updatedMessage } from "../src/swap.js";

const BANNED_WORDS = /\b(standby|leads|step down)\b/i;
const OUR_NUMBER = /\b(?:BOS|DR)-\d+/;
const OUR_PATH = /apps\/|\.ts\b/;
const RAW_CODE = /\bE[A-Z]{2,}\b|exit(?:ed)? (?:with )?code|status [0-9]{3}|\b[45][0-9]{2}\)?/;

/** The nine messages, each with the exact old sentence (or the shape of it) that must no longer appear and the new one. */
const MESSAGES: Array<{ id: string; old: RegExp; now: string }> = [
  {
    id: "U1 going back failed",
    old: /(?:start the previous server container by hand|see the update notes)/i,
    now: PLAIN_MESSAGES.goingBackFailed("server-blue"),
  },
  { id: "U2 wrong release", old: /kept as the standby, so the move was refused/i, now: PLAIN_MESSAGES.downgrade("1.2.3") },
  { id: "U3 handover failed", old: /leads again|step down|take over/i, now: PLAIN_MESSAGES.handoverFailed(PLAIN_MESSAGES.didNotTakeOver) },
  { id: "U4 incomplete release", old: /does not list every image the updater needs|missing:/i, now: PLAIN_MESSAGES.incompleteRelease },
  { id: "U5 release changed", old: /named in the request is not the one this signed release publishes/i, now: PLAIN_MESSAGES.releaseChanged },
  { id: "U11 ready to switch", old: /verified, downloaded and its Claude pack is installed\. It is ready/i, now: PLAIN_MESSAGES.readyToSwitch("1.2.3") },
  { id: "U13 not answering", old: /cannot tell which server version is serving|running version is not healthy/i, now: PLAIN_MESSAGES.notAnswering },
  { id: "U14 backup failed", old: /The backup could not be named|database backup failed, so nothing was changed\. The current version/i, now: PLAIN_MESSAGES.backupFailed },
  { id: "U16 plain runner", old: /use the plain image without the browser tools/i, now: PLAIN_MESSAGES.plainRunnersNoAddons },
];

describe("the nine updater messages (BOS-3767)", () => {
  for (const m of MESSAGES) {
    it(`${m.id}: the old sentence is gone and the new one is present`, () => {
      expect(m.now).not.toMatch(m.old);
      expect(m.now.length).toBeGreaterThan(20);
    });

    it(`${m.id}: no "standby", "leads" or "step down"; no number, path or raw error code of ours`, () => {
      expect(m.now).not.toMatch(BANNED_WORDS);
      expect(m.now).not.toMatch(OUR_NUMBER);
      expect(m.now).not.toMatch(OUR_PATH);
      expect(m.now).not.toMatch(RAW_CODE);
    });

    it(`${m.id}: ends with what to do or "Nothing is needed from you"`, () => {
      expect(m.now).toMatch(/(?:try again|try Install again|press Install again|install again|open Settings|follow "29 — Tune and troubleshoot"|reload this page and press Install again|Nothing is needed from you)/i);
    });
  }

  it("the U1 message names the command with the container it is given, and the guide by its title, not 'the update notes'", () => {
    const text = PLAIN_MESSAGES.goingBackFailed("acme-server-green");
    expect(text).toContain("docker start acme-server-green");
    expect(text).toContain("29 — Tune and troubleshoot");
    expect(text).not.toMatch(/update notes/i);
  });

  it("the four handover parts each read as a full clause and join into the U3 sentence", () => {
    for (const part of [PLAIN_MESSAGES.notToldToStepDown, PLAIN_MESSAGES.didNotStepDown, PLAIN_MESSAGES.notToldToTakeOver, PLAIN_MESSAGES.didNotTakeOver]) {
      expect(PLAIN_MESSAGES.handoverFailed(part)).toContain(part.replace(/\.$/, ""));
    }
    expect(PLAIN_MESSAGES.handoverFailed(PLAIN_MESSAGES.didNotStepDown)).toMatch(/^The current version did not hand over, so the old version carries on\./);
  });

  it("the U14 backup-not-named message also ends with a step", () => {
    expect(PLAIN_MESSAGES.backupNotNamed).toMatch(/try Install again later\.$/i);
  });
});

// BOS-4811: after the 15-minute watch the update message must not promise the previous version is "ready to go back to".
describe("the message after the 15-minute watch (BOS-4811)", () => {
  for (const stopped of [true, false]) {
    it(`${stopped ? "stopped" : "not stopped"}: says the watch is over, there is no switch back, and points to restoring a backup`, () => {
      const text = updatedMessage("0.1.0-beta.7", stopped);
      expect(text).toContain("Updated to 0.1.0-beta.7.");
      expect(text).not.toMatch(/ready to go back to/i);
      expect(text).not.toMatch(BANNED_WORDS);
      expect(text).toContain("15-minute watch");
      expect(text).toMatch(/there is no switch back in the app/i);
      expect(text).toContain("restoring a backup, which loses everything recorded since");
      expect(text).toContain('see "Going back after an update" in "35 — Install from ready-made images"');
    });
  }

  it("the old copy is named as kept stopped until the next update removes it only when it stopped", () => {
    expect(updatedMessage("0.1.0-beta.7", true)).toContain("previous version is kept stopped until the next update removes it");
    expect(updatedMessage("0.1.0-beta.7", false)).toMatch(/previous version could not be stopped; it no longer serves and the next update will remove it/);
  });
});
