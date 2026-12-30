// @vitest-environment jsdom
// BOS-4651: a lesson Edit over the limit is refused in plain words beside the note box, naming the
// limit and the length sent, and the typed text is kept so the owner can shorten it and send again.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Company, Decision } from "../src/api";
import { Decisions } from "../src/pages/Decisions";
import { clearAllDrafts } from "../src/drafts";
import { stubFetchByUrl } from "./stub-fetch";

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
  question: 'Add this lesson to Customer app\'s brief? "Run the migration check locally."',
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

const LIMIT_MESSAGE = "The lesson is 265 characters long and the limit is 240. Make it shorter.";

describe("lesson card Edit over the limit (BOS-4651)", () => {
  it("shows the refusal in plain words by the note box and keeps the typed text", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    stubFetchByUrl({
      "/api/companies/c1/company-lessons": { lessons: [] },
      "/api/decisions/tally*": { open: 1, waiting: 0 },
      "/api/decisions/d1/answer": (_: string, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ error: "invalid_answer", message: LIMIT_MESSAGE }), { status: 422, headers: { "content-type": "application/json" } });
      },
      "/api/decisions/d1/opened": {},
    });
    const onAnswered = vi.fn();
    render(<Decisions decisions={[lessonCard()]} companies={[company]} loaded agentsWorking={0} onAnswered={onAnswered} />);
    const box = screen.getByLabelText("Your one-line reason, or the corrected lesson (needed for Edit)") as HTMLTextAreaElement;
    const typed = "L".repeat(265);
    fireEvent.change(box, { target: { value: typed } });
    fireEvent.click(screen.getByRole("button", { name: /^Edit/ }));
    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toMatchObject({ answer: "Edit", note: typed });
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("The lesson is 265 characters long and the limit is 240. Make it shorter.");
    expect(alert.textContent).toContain("Your note is kept; try again.");
    // The card stayed open and the typed text is still in the box, word for word.
    expect(onAnswered).not.toHaveBeenCalled();
    expect(box.value).toBe(typed);
  });
});
