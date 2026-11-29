// Row 81 of the untested-helpers list: `runnerNameOf` (helpers.ts, BOS-2935).
// The runner image the launcher is given: the add-ons one only when the owner asked for
// add-ons AND the release lists that image, else the plain runner. Pure: no Docker, disk or network.
import { describe, expect, test } from "vitest";
import { runnerNameOf } from "../src/helpers.js";
import type { Release } from "../src/schema.js";

const digest = (c: string) => `sha256:${c.repeat(64)}`;

const image = (name: string, c: string) => ({ name, digest: digest(c), platformDigest: digest(c) });

const releaseWith = (names: string[]): Release =>
  ({
    version: "0.2.0",
    images: Object.fromEntries(names.map((name, i) => [name, image(name, String(i + 1))])),
  }) as unknown as Release;

const WITH_ADDONS = releaseWith(["boss-man-runner", "boss-man-runner-addons"]);
const WITHOUT_ADDONS = releaseWith(["boss-man-runner"]);

describe("runnerNameOf", () => {
  test("add-ons off gives the plain runner", () => {
    expect(runnerNameOf(WITH_ADDONS, false)).toBe("boss-man-runner");
  });

  test("add-ons on with the add-ons image in the release gives the add-ons runner", () => {
    expect(runnerNameOf(WITH_ADDONS, true)).toBe("boss-man-runner-addons");
  });

  test("add-ons on without the add-ons image in the release gives the plain runner", () => {
    expect(runnerNameOf(WITHOUT_ADDONS, true)).toBe("boss-man-runner");
  });

  test("add-ons off gives the plain runner even when the release lists the add-ons image", () => {
    expect(runnerNameOf(WITH_ADDONS, false)).toBe("boss-man-runner");
    expect(runnerNameOf(WITH_ADDONS, false)).not.toBe("boss-man-runner-addons");
  });
});
