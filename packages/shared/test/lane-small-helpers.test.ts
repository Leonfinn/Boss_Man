import { describe, expect, it } from "vitest";
import { connectValueHint, type ConnectOption } from "../src/funding.js";
import { EVENT_WATCH_DAYS, eventWatchEndsAt } from "../src/go-live.js";
import { SHORTCUT_NAME_MAX, shortcutNameTooLong } from "../src/shortcuts.js";

const DAY_MS = 24 * 60 * 60 * 1000;

const connectOption = (over: Partial<ConnectOption> = {}): ConnectOption => ({
  id: "example",
  name: "Example",
  cost: "Pay as you go",
  needs: "browser",
  kind: "api_payg",
  provider: "anthropic",
  secret: { kind: "anthropic_api_key", envName: "ANTHROPIC_API_KEY" },
  harness: "claude",
  model: "claude-sonnet-4-5",
  valueStarts: "sk-ant-api",
  steps: null,
  command: null,
  signIn: null,
  guide: "example",
  ...over,
});

describe("connectValueHint (BOS-2815)", () => {
  it("names the token for a Claude plan and shows its prefix without the trailing hyphen", () => {
    const option = connectOption({
      secret: { kind: "claude_oauth_token", envName: "CLAUDE_CODE_OAUTH_TOKEN" },
      valueStarts: "sk-ant-oat01-",
    });
    expect(connectValueHint(option)).toBe('The token starts with "sk-ant-oat01".');
  });

  it("calls an API key a key and keeps a prefix that has no trailing hyphen", () => {
    expect(connectValueHint(connectOption({ valueStarts: "sk-ant-api" }))).toBe('The key starts with "sk-ant-api".');
    expect(connectValueHint(connectOption({ valueStarts: "sk-" }))).toBe('The key starts with "sk".');
  });

  it("is null when there is no value to check or no expected start", () => {
    expect(connectValueHint(connectOption({ secret: null }))).toBeNull();
    expect(connectValueHint(connectOption({ valueStarts: null }))).toBeNull();
    expect(connectValueHint(connectOption({ secret: null, valueStarts: null }))).toBeNull();
  });
});

describe("eventWatchEndsAt (BOS-2863)", () => {
  it("uses the author's own end date when there is one", () => {
    expect(eventWatchEndsAt({ watchUntil: "2026-12-05T09:00:00.000Z" })?.toISOString()).toBe("2026-12-05T09:00:00.000Z");
    // The author's date wins even when go-live and merge times are recorded too.
    const ends = eventWatchEndsAt({
      watchUntil: "2026-12-05T09:00:00.000Z",
      liveAt: "2026-11-01T00:00:00.000Z",
      mergedAt: "2026-10-30T00:00:00.000Z",
    });
    expect(ends?.toISOString()).toBe("2026-12-05T09:00:00.000Z");
  });

  it("ends EVENT_WATCH_DAYS after go-live when no end date was given", () => {
    const liveAt = "2026-11-20T12:00:00.000Z";
    const ends = eventWatchEndsAt({ liveAt, mergedAt: "2026-11-10T12:00:00.000Z" });
    expect(ends?.getTime()).toBe(new Date(liveAt).getTime() + EVENT_WATCH_DAYS * DAY_MS);
    // Go-live wins over the merge time when both are recorded.
    expect(ends?.toISOString()).toBe("2026-11-27T12:00:00.000Z");
  });

  it("falls back to the merge time when no go-live was recorded", () => {
    const ends = eventWatchEndsAt({ liveAt: null, mergedAt: new Date("2026-11-20T12:00:00.000Z") });
    expect(ends?.toISOString()).toBe("2026-11-27T12:00:00.000Z");
  });

  it("is null for a ticket that never went live or merged", () => {
    expect(eventWatchEndsAt({})).toBeNull();
    expect(eventWatchEndsAt({ watchUntil: null, liveAt: null, mergedAt: null })).toBeNull();
  });
});

describe("shortcutNameTooLong (BOS-2669)", () => {
  it("allows a name up to the limit and refuses one over it", () => {
    expect(shortcutNameTooLong("")).toBe(false);
    expect(shortcutNameTooLong("a".repeat(SHORTCUT_NAME_MAX))).toBe(false);
    expect(shortcutNameTooLong("a".repeat(SHORTCUT_NAME_MAX + 1))).toBe(true);
  });

  it("counts characters as the owner sees them, so an emoji is one", () => {
    expect(SHORTCUT_NAME_MAX).toBe(40);
    expect(shortcutNameTooLong("😀".repeat(SHORTCUT_NAME_MAX))).toBe(false);
    expect(shortcutNameTooLong("😀".repeat(SHORTCUT_NAME_MAX + 1))).toBe(true);
  });
});
