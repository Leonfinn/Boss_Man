// @vitest-environment jsdom
// BOS-3462: the owner's lesson card offers "Every project in this company" beside "This project" (today's
// default). Ticking it and pressing Add sends company: true; leaving it off sends nothing, so the lesson
// stays on this project.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Company, Decision } from "../src/api";
import { Decisions } from "../src/pages/Decisions";
import { clearAllDrafts } from "../src/drafts";

afterEach(() => {
  clearAllDrafts();
  cleanup();
  vi.unstubAllGlobals();
});

const company: Company = { id: "c1", name: "App Co", mission: null, paused: false, agents: [] };
const lessonCard = (): Decision => ({
  id: "d1",
  companyId: "c1",
  kind: "question",
  question: "Add this lesson to Customer app's brief? \"Run the migration check locally.\"",
  options: ["Add", "Edit", "Drop"],
  recommendedOption: "Add",
  tier: "ceo",
  createdAt: new Date().toISOString(),
  companyName: "App Co",
  agentName: "CEO",
  blocks: [],
  score: 40,
  parts: { blocking: 20, urgency: 10, age: 10, liveRun: 0 },
  reasons: [],
  ageReason: "",
  dueDate: null,
  context: { type: "lesson", ticketId: "t1" },
});

const answerBodies = () => {
  const fetch = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
  vi.stubGlobal("fetch", fetch);
  return fetch;
};
const answerCall = (fetch: ReturnType<typeof answerBodies>) =>
  (fetch.mock.calls as unknown as Array<[string, { body?: string }]>).find(([url]) => String(url).includes("/api/decisions/d1/answer"));

describe("lesson card scope (BOS-3462)", () => {
  it("shows the scope choice and sends company: true when every project is ticked", async () => {
    const fetch = answerBodies();
    render(<Decisions decisions={[lessonCard()]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    const box = screen.getByRole("checkbox", { name: /Every project in this company/ });
    expect((box as HTMLInputElement).checked).toBe(false);
    fireEvent.click(box);
    expect((box as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: /^Add/ }));
    await waitFor(() => expect(answerCall(fetch)).toBeTruthy());
    expect(JSON.parse(answerCall(fetch)![1].body!)).toMatchObject({ answer: "Add", company: true });
  });

  it("sends no scope when the box is left off, so the lesson stays on this project", async () => {
    const fetch = answerBodies();
    render(<Decisions decisions={[lessonCard()]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: /^Add/ }));
    await waitFor(() => expect(answerCall(fetch)).toBeTruthy());
    expect(JSON.parse(answerCall(fetch)![1].body!)).not.toHaveProperty("company");
  });
});
