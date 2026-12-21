import { describe, expect, it } from "vitest";
import { MessageBlocks } from "../src/message-blocks.js";

describe("MessageBlocks (BOS-3651)", () => {
  it("keeps text written before a tool call apart from the reply after it, never glued", () => {
    const m = new MessageBlocks();
    m.add("Need exact");
    m.add(" names.");
    m.split(); // the tool call
    m.split(); // its update
    m.add("I've set up ");
    m.add("both tasks.");
    // The old runner joined every chunk: "Need exact names.I've set up both tasks."
    expect(m.update()).toEqual({ kind: "agent_message", text: "Need exact names.\n\nI've set up both tasks.", blocks: ["Need exact names.", "I've set up both tasks."] });
  });

  it("sends one block as before, with no blocks field, and nothing when the run wrote nothing", () => {
    const m = new MessageBlocks();
    expect(m.update()).toBeNull();
    m.split();
    expect(m.update()).toBeNull();
    m.add("Done: ");
    m.add("both tickets are written.");
    m.split(); // a tool call after the last text adds no empty block
    expect(m.update()).toEqual({ kind: "agent_message", text: "Done: both tickets are written." });
  });

  it("does not start a block on a tool call before any text, or on whitespace alone", () => {
    const m = new MessageBlocks();
    m.split();
    m.add("\n\n");
    m.split();
    m.add("The reply.");
    expect(m.update()).toEqual({ kind: "agent_message", text: "The reply." });
  });

  it("keeps the last block (the reply) first when the text is over the limit", () => {
    const m = new MessageBlocks();
    m.add("a".repeat(50));
    m.split();
    m.add("The reply.");
    const u = m.update(30)!;
    expect(u.blocks).toEqual(["a".repeat(18), "The reply."]);
    expect(u.text).toBe(`${"a".repeat(18)}\n\nThe reply.`);
    expect(u.text.length).toBeLessThanOrEqual(30);
  });
});
