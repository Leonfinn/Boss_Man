// BOS-3656: the line under a chat's name while the agent answers, in plain words, including the server's "your new message has been passed to it".
import { describe, expect, it } from "vitest";
import { busyText } from "../src/pages/Chat";

describe("the chat's busy line", () => {
  it("says a message passed into the live run was passed on, in the owner's words", () => {
    expect(busyText("answering: your new message has been passed to it", "Radagast")).toBe("Radagast is replying. Your new message has been passed to it.");
  });

  it("keeps the other lines as they were", () => {
    expect(busyText("answering", "Radagast")).toBe("Radagast is replying…");
    expect(busyText("queued", "Radagast")).toBe("Waiting for the runner…");
    expect(busyText("waiting: agent paused", "Radagast")).toBe("Waiting: agent paused");
    expect(busyText("waiting: waiting for an AI account to be connected", "Radagast")).toBe("Waiting for an AI account to be connected");
  });
});
