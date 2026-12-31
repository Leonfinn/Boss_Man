// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Company, Decision } from "../src/api";
import { Decisions } from "../src/pages/Decisions";
import { stubFetchByUrl } from "./stub-fetch";

// BOS-3865: on 6 Dec the owner read a finished-report card as asking them to paste something. Its second option,
// "I have a question (in my note)", carried the needs-note flag (BOS-2798), so the note box showed at once. On an
// info-only card the second option is now a plain "Ask a question": no note box shows until it is pressed, and it is
// labelled "Your question" and needs the question itself. The card never reads as a paste prompt.

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

const company: Company = { id: "c1", name: "App Co", mission: null, paused: false, agents: [] };
const card = (over: Partial<Decision> = {}): Decision => ({
  id: "d1",
  companyId: "c1",
  kind: "question",
  question: 'BOS-3750 "The finished report" is done. The report: "What I found" (page reports/found).',
  options: ["Got it", "Ask a question"],
  recommendedOption: "Got it",
  tier: "owner",
  createdAt: new Date().toISOString(),
  companyName: "App Co",
  agentName: null,
  blocks: [],
  about: [{ ticketId: "t1", title: "The finished report", ref: "BOS-3750" }] as Decision["about"],
  score: 10,
  parts: { blocking: 0, urgency: 0, age: 10, liveRun: 0 },
  reasons: [],
  ageReason: "",
  dueDate: null,
  context: { type: "report_ready", ticketId: "t1" },
  ...over,
});

function stub() {
  const answers: Array<Record<string, unknown>> = [];
  stubFetchByUrl({
    "/api/companies/c1/company-lessons": { lessons: [] },
    "/api/decisions/tally*": { open: 1, waiting: 0 },
    "/api/decisions/d1/answer": (_: string, init?: RequestInit) => {
      answers.push(JSON.parse(String(init?.body)));
      return { id: "d1" };
    },
    "/api/decisions/d1/opened": {},
  });
  return { answers };
}

const gotIt = () => screen.getByRole("button", { name: "Got it Recommended" }) as HTMLButtonElement;
const ask = () => screen.getByRole("button", { name: "Ask a question" }) as HTMLButtonElement;

describe("a finished-report card (BOS-3865)", () => {
  it("shows Got it and Ask a question, with no note box or paste prompt until Ask a question is pressed", () => {
    stub();
    render(<Decisions decisions={[card()]} companies={[company]} loaded agentsWorking={0} onAnswered={vi.fn()} />);
    expect(gotIt()).toBeTruthy();
    expect(ask()).toBeTruthy();
    // Nothing to paste: no note box, no "Paste your output here" label.
    expect(screen.queryByTestId("card-question")).toBeNull();
    expect(screen.queryByTestId("card-note")).toBeNull();
    expect(screen.queryByLabelText(/Paste your output here/)).toBeNull();
  });

  it("opens the 'Your question' box only after Ask a question is pressed", () => {
    stub();
    render(<Decisions decisions={[card()]} companies={[company]} loaded agentsWorking={0} onAnswered={vi.fn()} />);
    fireEvent.click(ask());
    expect(screen.getByLabelText("Your question")).toBeTruthy();
  });

  it("Got it with an empty note closes the card", async () => {
    const s = stub();
    render(<Decisions decisions={[card()]} companies={[company]} loaded agentsWorking={0} onAnswered={vi.fn()} />);
    expect(gotIt().disabled).toBe(false);
    fireEvent.click(gotIt());
    await waitFor(() => expect(s.answers).toHaveLength(1));
    expect(s.answers[0]).toMatchObject({ answer: "Got it" });
    expect(s.answers[0]).not.toHaveProperty("note");
  });

  it("Ask a question requires the question text before it sends, then sends it as the note", async () => {
    const s = stub();
    render(<Decisions decisions={[card()]} companies={[company]} loaded agentsWorking={0} onAnswered={vi.fn()} />);
    fireEvent.click(ask());
    const box = screen.getByLabelText("Your question");
    const send = screen.getByRole("button", { name: "Send my question" }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    // Spaces only still count as empty.
    fireEvent.change(box, { target: { value: "   " } });
    expect(send.disabled).toBe(true);
    fireEvent.click(send);
    expect(s.answers).toEqual([]);
    fireEvent.change(box, { target: { value: "Which check was retried?" } });
    expect(send.disabled).toBe(false);
    fireEvent.click(send);
    await waitFor(() => expect(s.answers).toHaveLength(1));
    expect(s.answers[0]).toMatchObject({ answer: "Ask a question", note: "Which check was retried?" });
  });
});

// BOS-3865 (criterion 1): the CEO's own cards said "I have a question (in my note)" and carried the needs-note flag, so
// their box read "Paste your output here for …". It must be worded for a question instead, and never say "Paste your output".
describe("a needs-note question option (BOS-3865 acceptance)", () => {
  const askCard = (over: Partial<Decision> = {}) =>
    card({
      question: 'BOS-3847 "The finished report" is done. The report: "What I found".',
      options: ["Got it", "I have a question (in my note)"],
      recommendedOption: "Got it",
      context: { type: "report_ready", ticketId: "t1", noteOptions: ["I have a question (in my note)"] },
      ...over,
    });

  it("words the box for a question and shows no 'Paste your output' text", () => {
    stub();
    render(<Decisions decisions={[askCard()]} companies={[company]} loaded agentsWorking={0} onAnswered={vi.fn()} />);
    expect(screen.queryByLabelText(/Paste your output here/)).toBeNull();
    expect(screen.queryByText(/Paste your output here/)).toBeNull();
    expect(screen.getByLabelText(/Type your question/)).toBeTruthy();
  });

  it("still keeps BOS-2798: the question option can't be sent empty, and Got it can", async () => {
    const s = stub();
    render(<Decisions decisions={[askCard()]} companies={[company]} loaded agentsWorking={0} onAnswered={vi.fn()} />);
    const askBtn = screen.getByRole("button", { name: "I have a question (in my note)" }) as HTMLButtonElement;
    expect(askBtn.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(/Type your question/), { target: { value: "Which check was retried?" } });
    expect(askBtn.disabled).toBe(false);
    // Got it needs nothing in the box.
    const gotItBtn = screen.getByRole("button", { name: "Got it Recommended" }) as HTMLButtonElement;
    expect(gotItBtn.disabled).toBe(false);
    fireEvent.click(gotItBtn);
    await waitFor(() => expect(s.answers).toHaveLength(1));
    expect(s.answers[0]).toMatchObject({ answer: "Got it" });
  });
});

// BOS-3865 (criterion 2): an option that really hands over command output keeps "Paste your output".
describe("a needs-note output option (BOS-3865 acceptance)", () => {
  it("still says 'Paste your output here'", () => {
    stub();
    const c = card({
      question: "Did the migration run clean on the live host?",
      options: ["Got it", "Done, output pasted in the note"],
      recommendedOption: "Got it",
      context: { type: "owner_todo", target: "server", noteOptions: ["Done, output pasted in the note"] },
    });
    render(<Decisions decisions={[c]} companies={[company]} loaded agentsWorking={0} onAnswered={vi.fn()} />);
    expect(screen.getByLabelText(/Paste your output here/)).toBeTruthy();
  });

  // Rod's must-fix: a pasted or typed hand-over without an output word must still read as a paste, not a question.
  it.each(["Done, pasted in my note", "I've typed it in my note"])("a pasted or typed hand-over (%s) keeps the paste wording, never 'Type your question'", (opt) => {
    stub();
    const c = card({
      question: "Run the check on the live host and give me what it prints.",
      options: ["Got it", opt],
      recommendedOption: opt,
      context: { type: "owner_todo", target: "server", noteOptions: [opt] },
    });
    render(<Decisions decisions={[c]} companies={[company]} loaded agentsWorking={0} onAnswered={vi.fn()} />);
    expect(screen.queryByText(/Type your question/)).toBeNull();
    expect(screen.queryByText(/Paste your output here for/)).toBeTruthy();
  });

  // A plain-note option ("Yes, with a note") gets note wording, never 'Type your question' or a paste prompt.
  it("a plain-note option reads as a note, not a question or a paste", () => {
    stub();
    const opt = "Yes, with a note";
    const c = card({
      question: "Keep the trial enabled for another week?",
      options: ["No", opt],
      recommendedOption: opt,
      context: { type: "question", noteOptions: [opt] },
    });
    render(<Decisions decisions={[c]} companies={[company]} loaded agentsWorking={0} onAnswered={vi.fn()} />);
    expect(screen.queryByText(/Type your question/)).toBeNull();
    expect(screen.queryByText(/Paste your output here for/)).toBeNull();
    expect(screen.getByLabelText(/Leave a note \(only if you press/)).toBeTruthy();
  });
});
