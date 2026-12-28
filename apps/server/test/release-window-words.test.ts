// BOS-3274 (row 132 of the untested-helpers page): the words for an open release window. `windowCloses` says when it
// closes (a Release run releases or is refused, or the UTC time limit; a skipped green run leaves it open, a half-made
// release waits for a Release run to finish the release, and a run still going is named without overriding that), and
// `windowWhy` says why it is open (the record cut to 12 characters, the opening time in UTC, and the workflow folder and
// docs-check line it protects).
// Both format a `ReleaseWindowOpen` they are given: fixed inputs here, no clock, database or network.
// BOS-4881: `windowClosesSentence` is the full closing sentence after `windowWhy` on the Merges tab; it must read as its
// own sentence for all four cases and never repeat the half-made opening from `windowWhy`.
import { describe, expect, it } from "vitest";
import { windowCloses, windowClosesSentence, windowWhy, type ReleaseWindowOpen } from "../src/services/release-window.js";

const open = (over: Partial<ReleaseWindowOpen> = {}): ReleaseWindowOpen => ({
  record: "a".repeat(40),
  openedAt: "2026-12-01T10:00:00.000Z",
  closesBy: "2026-12-03T22:00:00.000Z",
  ...over,
});

describe("windowCloses", () => {
  it("names the UTC date when no Release run is going", () => {
    expect(windowCloses(open())).toBe("closes when a Release run releases or is refused, or at 3 Dec 22:00 UTC");
  });

  it("reads the close time in UTC with a zero-padded hour and minute and an unpadded day", () => {
    expect(windowCloses(open({ closesBy: "2026-12-01T09:05:00.000Z" }))).toBe("closes when a Release run releases or is refused, or at 1 Dec 09:05 UTC");
    expect(windowCloses(open({ closesBy: "2026-12-31T23:59:00.000Z" }))).toBe("closes when a Release run releases or is refused, or at 31 Dec 23:59 UTC");
  });

  it("reads the close instant in UTC, not the string's own offset", () => {
    expect(windowCloses(open({ closesBy: "2026-12-04T01:00:00+02:00" }))).toBe("closes when a Release run releases or is refused, or at 3 Dec 23:00 UTC");
  });

  it("switches to the run-goes-now wording when a Release run is still going", () => {
    expect(windowCloses(open({ runGoing: { id: 7, url: "https://github.example.com/runs/7" } }))).toBe(
      "closes when the Release run going now releases or is refused, or at 3 Dec 22:00 UTC",
    );
  });

  it("uses the run-goes-now wording with the time even at or past its time limit", () => {
    expect(windowCloses(open({ closesBy: "2026-12-01T10:00:00.000Z", runGoing: { id: 7, url: "https://github.example.com/runs/7" } }))).toBe(
      "closes when the Release run going now releases or is refused, or at 1 Dec 10:00 UTC",
    );
  });

  it("names a half-made release and its version when a Release run failed after tagging", () => {
    const hm = { runId: 12, url: "https://github.example.com/runs/12", version: "0.1.0-beta.5", failedAt: "2026-12-11T10:21:24.000Z" };
    expect(windowCloses(open({ halfMade: hm }))).toBe(
      "a half-made release of 0.1.0-beta.5 is waiting to be finished; closes when a Release run finishes the release, or at 3 Dec 22:00 UTC",
    );
    expect(windowCloses(open({ halfMade: { ...hm, version: null } }))).toBe(
      "a half-made release is waiting to be finished; closes when a Release run finishes the release, or at 3 Dec 22:00 UTC",
    );
  });

  it("still names the half-made release while a resume run is going, not 'when the run going now ends'", () => {
    const hm = { runId: 12, url: "https://github.example.com/runs/12", version: "0.1.0-beta.5", failedAt: "2026-12-11T10:21:24.000Z" };
    const text = windowCloses(open({ halfMade: hm, runGoing: { id: 13, url: "https://github.example.com/runs/13" } }));
    expect(text).toBe(
      "a half-made release of 0.1.0-beta.5 is waiting to be finished (a Release run is going now); closes when a Release run finishes the release, or at 3 Dec 22:00 UTC",
    );
    expect(text).not.toContain("when the Release run going now");
  });
});

describe("windowClosesSentence (BOS-4881)", () => {
  const hm = { runId: 12, url: "https://github.example.com/runs/12", version: "0.1.0-beta.5", failedAt: "2026-12-11T10:21:24.000Z" };

  it("ordinary window with no run going", () => {
    const w = open();
    expect(windowClosesSentence(w)).toBe("It closes when a Release run releases or is refused, or at 3 Dec 22:00 UTC.");
    expect(`${windowWhy(w)} ${windowClosesSentence(w)}`).not.toContain("It a half-made");
  });

  it("ordinary window with a Release run going now", () => {
    const w = open({ runGoing: { id: 7, url: "https://github.example.com/runs/7" } });
    expect(windowClosesSentence(w)).toBe("It closes when the Release run going now releases or is refused, or at 3 Dec 22:00 UTC.");
  });

  it("half-made release with no run going: closes as its own sentence without repeating the opening", () => {
    const w = open({ halfMade: hm });
    expect(windowClosesSentence(w)).toBe("It closes when a Release run finishes the release, or at 3 Dec 22:00 UTC.");
    const line = `${windowWhy(w)} ${windowClosesSentence(w)}`;
    expect(line).toContain("A half-made release of 0.1.0-beta.5 is waiting to be finished:");
    expect(line).not.toContain("It a half-made");
    expect(line.match(/half-made release/gi)?.length).toBe(1);
    expect(line).toContain("3 Dec 22:00 UTC.");
  });

  it("half-made release with a Release run going now keeps that fact and the closing time", () => {
    const w = open({ halfMade: hm, runGoing: { id: 13, url: "https://github.example.com/runs/13" } });
    expect(windowClosesSentence(w)).toBe("A Release run is going now. It closes when a Release run finishes the release, or at 3 Dec 22:00 UTC.");
    const line = `${windowWhy(w)} ${windowClosesSentence(w)}`;
    expect(line).toContain("A Release run is going now.");
    expect(line.match(/half-made release/gi)?.length).toBe(1);
    expect(line).toContain("3 Dec 22:00 UTC.");
  });

  it("half-made release with no version still reads cleanly", () => {
    const w = open({ halfMade: { ...hm, version: null } });
    expect(windowClosesSentence(w)).toBe("It closes when a Release run finishes the release, or at 3 Dec 22:00 UTC.");
  });

  it("keeps windowCloses (and so windowLabel) unchanged for a half-made release", () => {
    expect(windowCloses(open({ halfMade: hm }))).toBe(
      "a half-made release of 0.1.0-beta.5 is waiting to be finished; closes when a Release run finishes the release, or at 3 Dec 22:00 UTC",
    );
  });
});

describe("windowWhy", () => {
  it("gives the full reason with the record cut to 12 characters and the opening time in UTC", () => {
    expect(windowWhy(open({ record: "0123456789abcdef0123456789abcdef01234567" }))).toBe(
      "The docs check up to 0123456789ab reached main at 1 Dec 10:00 UTC. A Release can only use it while main's workflow files and the docs-check line in CHANGELOG.md stay as they are, so approved changes to .github/workflows/ and that line wait until a Release run releases or is refused.",
    );
  });

  it("leaves a record of 12 characters or fewer whole", () => {
    expect(windowWhy(open({ record: "0123456789ab" }))).toBe(
      "The docs check up to 0123456789ab reached main at 1 Dec 10:00 UTC. A Release can only use it while main's workflow files and the docs-check line in CHANGELOG.md stay as they are, so approved changes to .github/workflows/ and that line wait until a Release run releases or is refused.",
    );
    expect(windowWhy(open({ record: "abc" }))).toContain("The docs check up to abc reached main");
  });

  it("reads the opening time in UTC with a zero-padded hour and minute and an unpadded day", () => {
    expect(windowWhy(open({ openedAt: "2026-12-01T09:05:00.000Z" }))).toContain("reached main at 1 Dec 09:05 UTC.");
    expect(windowWhy(open({ openedAt: "2026-12-31T23:59:00.000Z" }))).toContain("reached main at 31 Dec 23:59 UTC.");
  });

  it("reads the opening instant in UTC, not the string's own offset", () => {
    expect(windowWhy(open({ openedAt: "2026-12-02T01:00:00+02:00" }))).toContain("reached main at 1 Dec 23:00 UTC.");
  });

  it("says the same thing whether or not a Release run is going", () => {
    expect(windowWhy(open())).toBe(windowWhy(open({ runGoing: { id: 7, url: "https://github.example.com/runs/7" } })));
  });

  it("explains a half-made release in plain words, naming the version and both held surfaces", () => {
    const hm = { runId: 12, url: "https://github.example.com/runs/12", version: "0.1.0-beta.5", failedAt: "2026-12-11T10:21:24.000Z" };
    const why = windowWhy(open({ record: "7ca006ecc2eb6c49d3df0923bdc3c04cdf2e5447", halfMade: hm }));
    expect(why).toContain("A half-made release of 0.1.0-beta.5 is waiting to be finished");
    expect(why).toContain("wait until a Release run finishes the release");
    expect(why).toContain(".github/workflows/");
    expect(why).toContain("CHANGELOG.md");
    expect(why).toContain("7ca006ecc2eb");
  });
});
