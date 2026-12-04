// Row 199 of engineering/untested-pure-helpers-current-list-from-24-nov (BOS-3505): the fixed rules the
// anonymous-volume sweep reads. The sweep itself is tested in volume-sweep.test.ts; these pin the pure data it uses.
// Test file only: no source change.
import { describe, expect, it } from "vitest";
import { ANONYMOUS_VOLUME, COMPOSE_PROJECT_LABEL, STACK_VOLUME_LABEL } from "../src/volume-sweep.js";

const hex = (c: string) => c.repeat(64);

describe("ANONYMOUS_VOLUME (BOS-2926)", () => {
  it("matches Docker's 64-character lowercase hex volume ids", () => {
    expect(ANONYMOUS_VOLUME.test(hex("a"))).toBe(true);
    expect(ANONYMOUS_VOLUME.test("0123456789abcdef".repeat(4))).toBe(true);
    expect(ANONYMOUS_VOLUME.test("0".repeat(64))).toBe(true);
  });

  it("refuses a named volume, an empty name, the wrong length, uppercase and decorated ids", () => {
    expect(ANONYMOUS_VOLUME.test("bossman_claude-pack")).toBe(false);
    expect(ANONYMOUS_VOLUME.test("")).toBe(false);
    expect(ANONYMOUS_VOLUME.test("a".repeat(63))).toBe(false);
    expect(ANONYMOUS_VOLUME.test("a".repeat(65))).toBe(false);
    expect(ANONYMOUS_VOLUME.test("A".repeat(64))).toBe(false);
    expect(ANONYMOUS_VOLUME.test(`${hex("a")}-extra`)).toBe(false);
    expect(ANONYMOUS_VOLUME.test(`x${hex("a").slice(1)}`)).toBe(false);
    expect(ANONYMOUS_VOLUME.test(` ${hex("a")}`)).toBe(false);
  });

  it("is anchored, so a valid id inside a longer string is not a match", () => {
    expect(ANONYMOUS_VOLUME.test(`prefix-${hex("b")}`)).toBe(false);
    expect(ANONYMOUS_VOLUME.test(`${hex("b")}-suffix`)).toBe(false);
  });
});

describe("the volume ownership labels", () => {
  it("names Docker's compose project label and this stack's own volume label", () => {
    expect(COMPOSE_PROJECT_LABEL).toBe("com.docker.compose.project");
    expect(STACK_VOLUME_LABEL).toBe("boss-man.stack");
  });

  it("keeps the two labels apart, so one is never mistaken for the other", () => {
    expect(COMPOSE_PROJECT_LABEL).not.toBe(STACK_VOLUME_LABEL);
    expect(COMPOSE_PROJECT_LABEL.startsWith("com.docker.")).toBe(true);
    expect(STACK_VOLUME_LABEL.startsWith("com.docker.")).toBe(false);
  });
});
