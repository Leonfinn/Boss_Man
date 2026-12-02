// The strict shapes the updater reads in release.json and the instruction, pinned here so a change to a
// regex is a visible decision rather than a silent widening. No Docker, network or disk is touched.
import { describe, expect, test } from "vitest";
import {
  ADDONS_IMAGE,
  DIGEST_RE,
  IMAGE_NAMES,
  PACK_HASH_RE,
  REQUIRED_IMAGE_NAMES,
  VERSION_RE,
} from "../src/schema.js";

const hex = (n: number, c = "a") => c.repeat(n);

describe("VERSION_RE", () => {
  test.each([["0.1.0"], ["1.2.3"], ["10.20.30"], ["0.1.0-beta.2"], ["1.0.0-rc.1"]])("accepts %s", (version) => {
    expect(VERSION_RE.test(version)).toBe(true);
  });

  test.each([
    ["a v prefix", "v0.1.0"],
    ["two parts", "0.1"],
    ["four parts", "0.1.0.0"],
    ["an empty pre-release", "0.1.0-"],
    ["a path", "0.1.0/../x"],
    ["an underscore", "0.1.0-beta_1"],
    ["whitespace", " 0.1.0"],
    ["a newline", "0.1.0\n"],
  ])("refuses %s", (_name, version) => {
    expect(VERSION_RE.test(version)).toBe(false);
  });
});

describe("DIGEST_RE", () => {
  test.each([
    ["a sha256 digest", `sha256:${hex(64)}`],
    ["digits in the hash", `sha256:${hex(64, "0")}`],
  ])("accepts %s", (_name, digest) => {
    expect(DIGEST_RE.test(digest)).toBe(true);
  });

  test.each([
    ["no algorithm", hex(64)],
    ["a wrong algorithm", `sha512:${hex(64)}`],
    ["upper-case hex", `sha256:${hex(64, "A")}`],
    ["too short", `sha256:${hex(63)}`],
    ["too long", `sha256:${hex(65)}`],
    ["trailing text", `sha256:${hex(64)}-extra`],
  ])("refuses %s", (_name, digest) => {
    expect(DIGEST_RE.test(digest)).toBe(false);
  });
});

describe("PACK_HASH_RE", () => {
  test.each([["24 hex characters", hex(24)], ["mixed digits", "0123456789abcdef01234567"]])(
    "accepts %s",
    (_name, hash) => {
      expect(PACK_HASH_RE.test(hash)).toBe(true);
    },
  );

  test.each([
    ["23 characters", hex(23)],
    ["25 characters", hex(25)],
    ["upper-case hex", hex(24, "A")],
    ["a non-hex letter", `${hex(23)}g`],
    ["a sha256 digest", `sha256:${hex(64)}`],
  ])("refuses %s", (_name, hash) => {
    expect(PACK_HASH_RE.test(hash)).toBe(false);
  });
});

describe("image names", () => {
  test("the add-ons image has its fixed name", () => {
    expect(ADDONS_IMAGE).toBe("boss-man-runner-addons");
  });

  test("there are five required image names", () => {
    expect(REQUIRED_IMAGE_NAMES).toEqual([
      "boss-man-server",
      "boss-man-launcher",
      "boss-man-netguard",
      "boss-man-runner",
      "boss-man-updater",
    ]);
  });

  test("the full image list is the five required names plus the add-ons image", () => {
    expect(IMAGE_NAMES).toEqual([...REQUIRED_IMAGE_NAMES, ADDONS_IMAGE]);
    expect(IMAGE_NAMES).toHaveLength(6);
  });
});
