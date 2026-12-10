// docs/promo/facts.json is measured from the video files, never typed from memory (BOS-3694): the "with sound" mistake
// about the silent promo video happened twice. This runs scripts/media-facts.mjs on the files the site ships and fails
// when a number in facts.json differs, so a new video (or a re-encode) cannot leave an old fact behind.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { videoLength } from "../scripts/build.mjs";

const here = path.dirname(new URL(import.meta.url).pathname);
const repo = path.join(here, "..", "..", "..");
const facts = JSON.parse(readFileSync(path.join(repo, "docs/promo/facts.json"), "utf8"));

// The script's JSON output for one file, using the Node reader (the runner has no ffprobe).
const measured = (file: string) =>
  JSON.parse(
    execFileSync("node", [path.join(repo, "scripts/media-facts.mjs"), path.join(repo, file), "--json", "--no-ffprobe"], {
      encoding: "utf8",
    }),
  );

describe("docs/promo/facts.json", () => {
  for (const [name, fact] of Object.entries(facts).filter(([k]) => !k.startsWith("_"))) {
    it(`matches the measured ${name} video: ${fact.file}`, () => {
      const f = measured(fact.file);
      expect(f.bytes, `${name} size`).toBe(fact.bytes);
      expect(f.seconds, `${name} length`).toBeCloseTo(fact.seconds, 3);
      expect(f.width, `${name} width`).toBe(fact.width);
      expect(f.height, `${name} height`).toBe(fact.height);
      if (fact.fps !== undefined) expect(f.fps, `${name} frame rate`).toBeCloseTo(fact.fps, 2);
      expect(f.hasAudio, `${name} audio`).toBe(fact.hasAudio);
    });
  }

  it("the promo video is silent, and the facts say so, in the words a reader would check", () => {
    // The exact mistake: the full video has no audio track, so its fact is false.
    expect(facts.full.hasAudio).toBe(false);
    expect(facts.loop.hasAudio).toBe(false);
  });

  it("reads the full video's length for owner-facing text, rounded to the nearest second", () => {
    // 63.136 s reads as 1 minute 3 seconds; the button and the video's label quote this, not a typed number.
    expect(videoLength(facts.full.seconds)).toBe("1 minute 3 seconds");
    expect(videoLength(60)).toBe("1 minute");
    expect(videoLength(9.6)).toBe("10 seconds");
    expect(videoLength(125)).toBe("2 minutes 5 seconds");
  });
});
