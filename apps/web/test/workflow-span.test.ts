import { describe, expect, it } from "vitest";
import { span } from "../src/pages/Workflow";

const minutes = (n: number) => n * 60_000;
const hours = (n: number) => n * 3_600_000;

describe("Workflow span (BOS-3091)", () => {
  it("shows a dash when there is no number", () => {
    expect(span(null)).toBe("–");
  });

  it("gives whole minutes under an hour, with a floor of 1m", () => {
    expect(span(0)).toBe("1m");
    expect(span(30_000)).toBe("1m");
    expect(span(minutes(45))).toBe("45m");
    expect(span(minutes(59))).toBe("59m");
  });

  it("rounds minutes to the nearest whole minute", () => {
    expect(span(minutes(1.4))).toBe("1m");
    expect(span(minutes(1.6))).toBe("2m");
    expect(span(minutes(20.5))).toBe("21m");
  });

  it("gives hours from one hour, to one decimal below ten hours", () => {
    expect(span(hours(1))).toBe("1.0h");
    expect(span(minutes(90))).toBe("1.5h");
    expect(span(hours(3.5))).toBe("3.5h");
    expect(span(hours(9.9))).toBe("9.9h");
  });

  it("gives whole hours from ten hours, below two days", () => {
    expect(span(hours(10))).toBe("10h");
    expect(span(hours(10.5))).toBe("11h");
    expect(span(hours(47))).toBe("47h");
  });

  it("gives whole days from two days", () => {
    expect(span(hours(48))).toBe("2d");
    expect(span(hours(72))).toBe("3d");
    expect(span(hours(24 * 30))).toBe("30d");
  });
});
