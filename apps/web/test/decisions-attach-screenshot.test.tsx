// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Company, Decision } from "../src/api";
import { Decisions } from "../src/pages/Decisions";
import { stubFetchByUrl } from "./stub-fetch";

// BOS-2742: on 26 Nov the owner pressed "Done, screenshot of the result attached" on a card (BOS-2597); it closed at
// once with nowhere to put the picture. A card option that promises a screenshot now shows a box to paste or attach
// it, refuses the press with nothing attached ("Attach the screenshot first") and sends the picture's link in the note.

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

const DONE_SHOT = "Done, screenshot of the result attached";
const IMAGE_ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const MARKDOWN = `![live-test.png](/api/ticket-images/${IMAGE_ID})`;
const company: Company = { id: "c1", name: "App Co", mission: null, paused: false, agents: [] };
const card = (over: Partial<Decision> = {}): Decision => ({
  id: "d1",
  companyId: "c1",
  kind: "question",
  question: "Run Google's live test on the sitemap.",
  options: [DONE_SHOT, "It failed"],
  recommendedOption: DONE_SHOT,
  tier: "owner",
  createdAt: new Date().toISOString(),
  companyName: "App Co",
  agentName: "Engineer",
  blocks: [{ ticketId: "t1", title: "Submit the sitemap", ref: "BOS-2597" }] as Decision["blocks"],
  score: 10,
  parts: { blocking: 0, urgency: 0, age: 10, liveRun: 0 },
  reasons: [],
  ageReason: "",
  dueDate: null,
  context: { type: "question" },
  ...over,
});

function stub() {
  const answers: Array<Record<string, unknown>> = [];
  const uploads: Array<Record<string, unknown>> = [];
  const fetchMock = stubFetchByUrl({
    "/api/companies/c1/company-lessons": { lessons: [] },
    "/api/decisions/tally*": { open: 1, waiting: 0 },
    "/api/companies/c1/images": (_: string, init?: RequestInit) => {
      uploads.push(JSON.parse(String(init?.body)));
      return { id: IMAGE_ID, markdown: MARKDOWN };
    },
    "/api/decisions/d1/answer": (_: string, init?: RequestInit) => {
      answers.push(JSON.parse(String(init?.body)));
      return { id: "d1" };
    },
    "/api/decisions/d1/opened": {},
  });
  return { fetchMock, answers, uploads };
}

const paste = (el: HTMLElement) => {
  const file = new File([new Uint8Array([137, 80, 78, 71])], "live-test.png", { type: "image/png" });
  fireEvent.paste(el, { clipboardData: { files: [file], getData: () => "" } });
};

describe("an option that promises a screenshot (BOS-2742)", () => {
  it("shows a box to paste it in, and pressing the option with nothing attached keeps the card open", async () => {
    const s = stub();
    const onAnswered = vi.fn();
    render(<Decisions decisions={[card()]} companies={[company]} loaded agentsWorking={0} onAnswered={onAnswered} />);
    const box = screen.getByLabelText(/Screenshot for "Done, screenshot of the result attached": paste it here or use Attach file\./);
    expect(screen.getByRole("button", { name: "Attach file" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: `${DONE_SHOT} Recommended` }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/^Attach the screenshot first/);
    expect(s.answers).toEqual([]);
    expect(onAnswered).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(box);
  });

  it("sends the pasted screenshot's link in the note, uploaded to the card's ticket", async () => {
    const s = stub();
    render(<Decisions decisions={[card()]} companies={[company]} loaded agentsWorking={0} onAnswered={vi.fn()} />);
    const box = screen.getByLabelText(/Screenshot for/);
    fireEvent.change(box, { target: { value: "It passed." } });
    paste(box);
    await waitFor(() => expect(screen.getByRole("img", { name: "live-test.png" })).toBeTruthy());
    expect(s.uploads[0]).toMatchObject({ ticketId: "t1" });
    fireEvent.click(screen.getByRole("button", { name: `${DONE_SHOT} Recommended` }));
    await waitFor(() => expect(s.answers).toHaveLength(1));
    expect(s.answers[0]).toMatchObject({ answer: DONE_SHOT });
    expect(String(s.answers[0]!.note)).toContain("It passed.");
    expect(String(s.answers[0]!.note)).toContain(MARKDOWN);
  });

  it("an option the raiser flagged needs one too, and a plain card shows no attach box", () => {
    stub();
    const { unmount } = render(<Decisions decisions={[card({ options: ["Sent", "Not now"], recommendedOption: "Sent", context: { type: "question", attachOptions: ["Sent"] } })]} companies={[company]} loaded agentsWorking={0} onAnswered={vi.fn()} />);
    expect(screen.getByLabelText(/Screenshot for "Sent"/)).toBeTruthy();
    unmount();
    render(<Decisions decisions={[card({ options: ["Yes", "No"], recommendedOption: "Yes" })]} companies={[company]} loaded agentsWorking={0} onAnswered={vi.fn()} />);
    expect(screen.queryByTestId("card-attach")).toBeNull();
  });

  it("the to-do's 'What went wrong' box takes a pasted picture, sent with 'A step failed'", async () => {
    const s = stub();
    const todo = card({ options: ["Done", "My screen looks different (I'll attach a screenshot)", "A step failed"], recommendedOption: "Done", context: { type: "owner_todo", steps: ["Open GitHub."], attachOptions: ["My screen looks different (I'll attach a screenshot)"] } });
    render(<Decisions decisions={[todo]} companies={[company]} loaded agentsWorking={0} onAnswered={vi.fn()} />);
    const box = screen.getByLabelText(/^What went wrong \(if a step failed\)\. Screenshot for "My screen looks different/);
    paste(box);
    await waitFor(() => expect(screen.getByRole("img", { name: "live-test.png" })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "A step failed" }));
    await waitFor(() => expect(s.answers).toHaveLength(1));
    expect(s.answers[0]).toMatchObject({ answer: "A step failed" });
    expect(String(s.answers[0]!.note)).toContain(MARKDOWN);
  });

  it("a plan card's note takes a pasted picture, sent with 'Keep planning' (BOS-3140)", async () => {
    const s = stub();
    const plan = card({ options: ["Approve", "Keep planning"], recommendedOption: "Approve", context: { type: "question" } });
    render(<Decisions decisions={[plan]} companies={[company]} loaded agentsWorking={0} onAnswered={vi.fn()} />);
    const box = screen.getByLabelText(/^Note for Engineer, sent with "Keep planning"\. Paste a screenshot here or use Attach file\./);
    expect(screen.getByRole("button", { name: "Attach file" })).toBeTruthy();
    paste(box);
    await waitFor(() => expect(screen.getByRole("img", { name: "live-test.png" })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Keep planning" }));
    await waitFor(() => expect(s.answers).toHaveLength(1));
    expect(s.answers[0]).toMatchObject({ answer: "Keep planning" });
    expect(String(s.answers[0]!.note)).toContain(MARKDOWN);
  });

  it("Attach file on the first card adds the file to THAT card even when another attachable card sits below it (BOS-4967)", async () => {
    const s = stub();
    const first = card({ id: "d1", blocks: [{ ticketId: "t1", title: "First", ref: "APP-11" }] as Decision["blocks"] });
    const second = card({ id: "d2", question: "Second card needing a screenshot.", blocks: [{ ticketId: "t2", title: "Second", ref: "APP-12" }] as Decision["blocks"] });
    render(<Decisions decisions={[first, second]} companies={[company]} loaded agentsWorking={0} onAnswered={vi.fn()} />);
    const firstCard = document.getElementById("decision-d1")!;
    const secondCard = document.getElementById("decision-d2")!;
    const firstBtn = firstCard.querySelector<HTMLButtonElement>('button[title*="paste"]')!;
    // Intercept which <input type="file"> the button actually clicks (what the browser opens its file picker for).
    let openedInput: HTMLInputElement | null = null;
    for (const inp of document.querySelectorAll<HTMLInputElement>('input[type="file"]')) {
      inp.addEventListener("click", () => {
        openedInput = inp;
      });
    }
    fireEvent.click(firstBtn);
    expect(openedInput).not.toBeNull();
    expect(firstCard.contains(openedInput)).toBe(true);
    const file = new File([new Uint8Array([137, 80, 78, 71])], "phone-shot.png", { type: "image/png" });
    fireEvent.change(openedInput!, { target: { files: [file] } });
    await waitFor(() => expect(firstCard.querySelector('img[alt="live-test.png"]')).toBeTruthy());
    expect(secondCard.querySelector("img")).toBeNull();
    expect(s.uploads[0]).toMatchObject({ ticketId: "t1" });
  });

  it("Attach file in 'Write my own answer' on the first card works when another attachable card sits below it (BOS-4967)", async () => {
    const s = stub();
    const first = card({ id: "d1", options: ["Yes", "No"], recommendedOption: "Yes", blocks: [{ ticketId: "t1", title: "First", ref: "APP-11" }] as Decision["blocks"] });
    const second = card({ id: "d2", question: "Another card with Attach file.", blocks: [{ ticketId: "t2", title: "Second", ref: "APP-12" }] as Decision["blocks"] });
    render(<Decisions decisions={[first, second]} companies={[company]} loaded agentsWorking={0} onAnswered={vi.fn()} />);
    const firstCard = document.getElementById("decision-d1")!;
    fireEvent.click(firstCard.querySelector("button.linkish")!);
    const firstBtn = firstCard.querySelector<HTMLButtonElement>('button[title*="paste"]')!;
    let openedInput: HTMLInputElement | null = null;
    for (const inp of document.querySelectorAll<HTMLInputElement>('input[type="file"]')) {
      inp.addEventListener("click", () => {
        openedInput = inp;
      });
    }
    fireEvent.click(firstBtn);
    expect(openedInput).not.toBeNull();
    expect(firstCard.contains(openedInput)).toBe(true);
    const file = new File([new Uint8Array([137, 80, 78, 71])], "own-shot.png", { type: "image/png" });
    fireEvent.change(openedInput!, { target: { files: [file] } });
    await waitFor(() => expect(firstCard.querySelector('img[alt="live-test.png"]')).toBeTruthy());
    expect(s.uploads[0]).toMatchObject({ ticketId: "t1" });
    fireEvent.click(firstCard.querySelector('button[type="submit"]')!);
    await waitFor(() => expect(s.answers).toHaveLength(1));
    expect(String(s.answers[0]!.answer)).toContain(MARKDOWN);
  });

  it("Attach file on a card from another company uploads to that card's own company, not companies[0] (BOS-4967)", async () => {
    const uploads: Array<{ url: string; body: Record<string, unknown> }> = [];
    const answers: Array<Record<string, unknown>> = [];
    const other: Company = { id: "c2", name: "Other Co", mission: null, paused: false, agents: [] };
    stubFetchByUrl({
      "/api/companies/c1/company-lessons": { lessons: [] },
      "/api/decisions/tally*": { open: 1, waiting: 0 },
      "/api/companies/c2/images": (url: string, init?: RequestInit) => {
        uploads.push({ url, body: JSON.parse(String(init?.body)) });
        return { id: IMAGE_ID, markdown: MARKDOWN };
      },
      "/api/companies/c1/images": () => new Response(JSON.stringify({ error: "rejected", message: "No ticket with that id in this company." }), { status: 422, headers: { "content-type": "application/json" } }),
      "/api/decisions/d-other/answer": (_: string, init?: RequestInit) => {
        answers.push(JSON.parse(String(init?.body)));
        return { id: "d-other" };
      },
      "/api/decisions/d-other/opened": {},
    });
    const otherCard = card({ id: "d-other", companyId: "c2", companyName: "Other Co", blocks: [{ ticketId: "t-other", title: "Account check", ref: "OTH-11" }] as Decision["blocks"] });
    render(<Decisions decisions={[otherCard]} companies={[company, other]} loaded agentsWorking={0} onAnswered={vi.fn()} />);
    const cardEl = document.getElementById("decision-d-other")!;
    const input = cardEl.querySelector<HTMLInputElement>('input[type="file"]')!;
    const file = new File([new Uint8Array([137, 80, 78, 71])], "phone-screenshot.jpg", { type: "image/jpeg" });
    fireEvent.change(input, { target: { files: [file] } });
    await waitFor(() => expect(cardEl.querySelector('img[alt="live-test.png"]')).toBeTruthy());
    expect(uploads).toHaveLength(1);
    expect(uploads[0]).toMatchObject({ url: "/api/companies/c2/images", body: { ticketId: "t-other" } });
  });

  it("shows a plain error next to the card's Attach file button when a file can't be added (BOS-4967)", async () => {
    stubFetchByUrl({
      "/api/companies/c1/company-lessons": { lessons: [] },
      "/api/decisions/tally*": { open: 2, waiting: 0 },
      "/api/companies/c1/images": () => new Response(JSON.stringify({ error: "rejected", message: "This ticket already has 100 images." }), { status: 422, headers: { "content-type": "application/json" } }),
      "/api/decisions/d1/opened": {},
      "/api/decisions/d2/opened": {},
    });
    const first = card({ id: "d1" });
    const second = card({ id: "d2", question: "Second card" });
    render(<Decisions decisions={[first, second]} companies={[company]} loaded agentsWorking={0} onAnswered={vi.fn()} />);
    const firstCard = document.getElementById("decision-d1")!;
    const secondCard = document.getElementById("decision-d2")!;
    let openedInput: HTMLInputElement | null = null;
    for (const inp of document.querySelectorAll<HTMLInputElement>('input[type="file"]')) {
      inp.addEventListener("click", () => {
        openedInput = inp;
      });
    }
    fireEvent.click(firstCard.querySelector<HTMLButtonElement>('button[title*="paste"]')!);
    expect(openedInput).not.toBeNull();
    const file = new File([new Uint8Array([137, 80, 78, 71])], "shot.png", { type: "image/png" });
    fireEvent.change(openedInput!, { target: { files: [file] } });
    await waitFor(() => expect(firstCard.querySelector('[role="alert"]')?.textContent).toContain("This ticket already has 100 images."));
    expect(secondCard.querySelector('[role="alert"]')).toBeNull();
  });
});
