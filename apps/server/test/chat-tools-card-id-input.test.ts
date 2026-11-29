// BOS-2959 (row 70b): direct tests for two small server predicates the lane list flagged as untested:
// chat.ts `chatHasWorkTools` (does an agent's owner chat get its working tools?) and card-id.ts
// `cardIdInput` (the input schema for a card id: a full id or a short prefix).
import { describe, expect, it } from "vitest";
import { chatHasWorkTools } from "../src/services/chat.js";
import { cardIdInput } from "../src/services/card-id.js";

const CARD_ID_MESSAGE = "Give the card's id: the full id, or the first 8 characters shown with it.";

describe("chatHasWorkTools", () => {
  it("gives an ordinary working agent its working tools in the owner chat", () => {
    expect(chatHasWorkTools({ role: "engineer", duty: null })).toBe(true);
    expect(chatHasWorkTools({ role: "worker", duty: null })).toBe(true);
  });

  it("does not give the CEO its working tools in the owner chat", () => {
    expect(chatHasWorkTools({ role: "ceo", duty: null })).toBe(false);
  });

  it("keeps the Scrum Master and personal assistant on the narrower chat", () => {
    expect(chatHasWorkTools({ role: "engineer", duty: "scrum_master" })).toBe(false);
    expect(chatHasWorkTools({ role: "engineer", duty: "assistant" })).toBe(false);
  });

  it("ranks the assistant duty above the CEO role", () => {
    expect(chatHasWorkTools({ role: "ceo", duty: "assistant" })).toBe(false);
  });
});

describe("cardIdInput", () => {
  const parse = (value: string) => cardIdInput().safeParse(value);
  const messageOf = (value: string) => {
    const r = parse(value);
    return r.success ? undefined : r.error.issues[0]?.message;
  };

  it("accepts a full card id", () => {
    const id = "11111111-1111-4222-8333-444455556666";
    expect(parse(id)).toEqual({ success: true, data: id });
  });

  it("accepts an 8-character prefix", () => {
    expect(parse("ec4843ae")).toEqual({ success: true, data: "ec4843ae" });
  });

  it("trims whitespace before deciding", () => {
    expect(parse("  ec4843ae  ")).toEqual({ success: true, data: "ec4843ae" });
  });

  it("refuses a too-short value with its message", () => {
    const r = parse("abc12");
    expect(r.success).toBe(false);
    expect(messageOf("abc12")).toBe(CARD_ID_MESSAGE);
  });

  it("refuses a non-hex value with its message", () => {
    const r = parse("nothex");
    expect(r.success).toBe(false);
    expect(messageOf("nothex")).toBe(CARD_ID_MESSAGE);
  });
});
