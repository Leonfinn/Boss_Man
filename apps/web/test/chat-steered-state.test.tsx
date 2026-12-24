// @vitest-environment jsdom
// BOS-3656: while the agent answers and a newer message has been passed into that run, the chat says so under the agent's name
// and in the thread list, instead of the plain "is replying…" or a silent wait.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { Company } from "../src/api";
import { ChatPage } from "../src/pages/Chat";
import { stubFetchByUrl } from "./stub-fetch";

Element.prototype.scrollIntoView = () => {};
afterEach(() => {
  cleanup();
  sessionStorage.clear();
  localStorage.clear();
});

const company = { id: "c1", name: "App Co", agents: [{ id: "a1", name: "Radagast", role: "ceo" }] } as unknown as Company;
const sentFrom = Date.now() - 60_000;
const owner = (id: string, text: string, s: number) => ({ id, role: "owner", text, createdAt: new Date(sentFrom + s * 1000).toISOString() });

function chatWith(state: string) {
  stubFetchByUrl({
    "/api/companies/c1/chat/threads": [{ id: "a1", name: "Radagast", role: "ceo", duty: null, state, last: null }],
    "/api/companies/c1/chat": { agentId: "a1", state, hasMore: false, items: [owner("m1", "Look into the failing checks.", 0), owner("m2", "Also check the update hold.", 40)] },
  });
  return render(<ChatPage companies={[company]} companyId="c1" agentId="a1" go={() => {}} onChanged={() => {}} />);
}

describe("chat: a message passed into the live run (BOS-3656)", () => {
  it("says the new message was passed to the run that is answering, under the agent's name", async () => {
    chatWith("answering: your new message has been passed to it");
    const lines = await screen.findAllByText("Radagast is replying. Your new message has been passed to it.");
    // The line under the agent's name (the thread list, with several agents, uses the same function).
    expect(lines.length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText("Radagast is replying…")).toBeNull();
  });

  it("while no message was passed in, the plain line stays", async () => {
    chatWith("answering");
    expect((await screen.findAllByText("Radagast is replying…")).length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText(/has been passed to it/)).toBeNull();
  });
});
