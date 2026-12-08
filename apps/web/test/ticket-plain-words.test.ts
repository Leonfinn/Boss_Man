// BOS-3649: the ticket page's owner-facing words, read from its source with no browser. The Changes tab's
// offline line and the saved-turn word are what the owner reads, and "worktree" must not reach them.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { OWNER_TERMS } from "@boss-man/shared";

const src = fileURLToPath(new URL("../src", import.meta.url));
const ticket = readFileSync(join(src, "pages/Ticket.tsx"), "utf8");
const transcript = readFileSync(join(src, "transcript.ts"), "utf8");

/** The text runs the owner reads: string literals and JSX text, with comments blanked out. */
function ownerText(file: string): string {
  return file
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .map((l) => l.replace(/(^|[^:"'`])\/\/.*$/, "$1"))
    .join("\n");
}

describe("Ticket page: changes and saved turns in plain words (BOS-3649)", () => {
  it("the offline line on the Changes tab names the working copy", () => {
    expect(ticket).toContain("The changes come from the runner that holds this ticket's working copy.");
  });

  it("no owner-facing string on the ticket page says 'worktree'", () => {
    expect(ownerText(ticket).toLowerCase()).not.toContain("worktree");
  });

  it("the ticket page and the run transcript use the same word for a saved turn", () => {
    const ticketCheckpoint = /checkpoint \{\w+\.turn\.number\}/.test(ticket);
    const transcriptCheckpoint = transcript.includes("Checkpoint ${");
    expect(ticketCheckpoint).toBe(transcriptCheckpoint);
    if (ticketCheckpoint) {
      expect(OWNER_TERMS.map((t) => t.id)).toContain("checkpoint");
    }
  });
});
