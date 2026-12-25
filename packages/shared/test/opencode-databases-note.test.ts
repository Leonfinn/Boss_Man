import { describe, expect, it } from "vitest";
import { opencodeDatabasesNote } from "../src/disk-breakdown.js";

const GB = 1024 ** 3;

// BOS-3475 review: the sentence on the disk card's Runner working data line about the agents' own OpenCode databases.
describe("opencodeDatabasesNote", () => {
  it("says nothing when no agent has its own database (an unfenced runner's only database is in OpenCode run history)", () => {
    expect(opencodeDatabasesNote(undefined)).toBe("");
    expect(opencodeDatabasesNote({ databases: 0, bytes: 0, freeBytes: 0, notIncremental: 0, sessions: 0, oldestDays: null, largestBytes: 0 })).toBe("");
  });

  it("words one database, one session and one day in the singular", () => {
    const note = opencodeDatabasesNote({ databases: 1, bytes: 2 * GB, freeBytes: 1 * GB, notIncremental: 1, sessions: 1, oldestDays: 1, largestBytes: 2 * GB });
    expect(note).toBe(
      ". 1 agent's own OpenCode database takes 2.0 GB, 1.0 GB of that space not yet given back; 1 not yet set up to shrink, so deleting old sessions does not make it smaller; 1 session, the oldest 1 day old",
    );
  });

  it("words several in the plural and names the largest", () => {
    const note = opencodeDatabasesNote({ databases: 3, bytes: 6 * GB, freeBytes: 0, notIncremental: 0, sessions: 40, oldestDays: 5, largestBytes: 4 * GB });
    expect(note).toBe(". 3 agents' own OpenCode databases take 6.0 GB (largest 4.0 GB), 0.0 GB of that space not yet given back; 40 sessions, the oldest 5 days old");
  });
});
