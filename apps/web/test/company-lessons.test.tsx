// @vitest-environment jsdom
// BOS-3517: the owner's Company-wide lessons list shows each lesson with its approval date, removes one after
// one confirm, and says plainly when there are none or the read/remove failed.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Company } from "../src/api";
import { approvedDate, CompanyLessons } from "../src/components/CompanyLessons";
import { Wiki } from "../src/pages/Wiki";

beforeEach(() => {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {} }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
const lessons = [
  { text: "Run the migration check locally before approving.", approvedAt: ago(26) },
  { text: "Keep secrets out of logs.", approvedAt: ago(7) },
];

describe("Company-wide lessons screen (BOS-3517)", () => {
  it("lists each lesson with the date it was approved and removes one after a confirm", async () => {
    let rows = [...lessons];
    const calls: Array<{ url: string; method?: string; body?: unknown }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url: String(url), method: init?.method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
        if (init?.method === "DELETE") {
          const b = JSON.parse(String(init.body)) as { text: string };
          rows = rows.filter((l) => l.text !== b.text);
          return reply({ lessons: rows });
        }
        return reply({ lessons: rows });
      }),
    );
    const confirmed = vi.spyOn(window, "confirm").mockReturnValue(true);
    render(<CompanyLessons companyId="11111111-1111-4111-8111-111111111111" />);
    await screen.findByText("Run the migration check locally before approving.");
    expect(screen.getByText("Keep secrets out of logs.")).toBeTruthy();
    expect(screen.getByText(`Approved ${approvedDate(lessons[0]!.approvedAt)}`)).toBeTruthy();
    expect(screen.getByText(`Approved ${approvedDate(lessons[1]!.approvedAt)}`)).toBeTruthy();
    expect(screen.getAllByRole("button", { name: /Remove company-wide lesson:/ })).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "Remove company-wide lesson: Run the migration check locally before approving." }));
    expect(confirmed).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(calls.some((c) => c.method === "DELETE" && c.url.includes("/api/companies/11111111-1111-4111-8111-111111111111/company-lessons"))).toBe(true));
    const del = calls.find((c) => c.method === "DELETE")!;
    expect(del.body).toEqual({ text: "Run the migration check locally before approving." });
    await waitFor(() => expect(screen.queryByText("Run the migration check locally before approving.")).toBeNull());
    expect(screen.getByText("Keep secrets out of logs.")).toBeTruthy();
  });

  it("shows a plain empty line when the company has no company-wide lessons", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply({ lessons: [] })));
    render(<CompanyLessons companyId="c1" />);
    const empty = await screen.findByTestId("company-lessons-empty");
    expect(empty.textContent).toContain("No company-wide lessons yet.");
    expect(screen.queryByRole("button", { name: /Remove/ })).toBeNull();
  });

  it("does nothing when the owner cancels the confirm", async () => {
    const calls: Array<{ method?: string }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        calls.push({ method: init?.method });
        return reply({ lessons });
      }),
    );
    vi.spyOn(window, "confirm").mockReturnValue(false);
    render(<CompanyLessons companyId="c1" />);
    await screen.findByText("Keep secrets out of logs.");
    fireEvent.click(screen.getByRole("button", { name: "Remove company-wide lesson: Keep secrets out of logs." }));
    await waitFor(() => expect(calls.length).toBeGreaterThan(0));
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    expect(screen.getByText("Keep secrets out of logs.")).toBeTruthy();
  });

  it("keeps the row and shows the error when removing fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => (init?.method === "DELETE" ? reply({ error: "boom" }, 500) : reply({ lessons }))),
    );
    vi.spyOn(window, "confirm").mockReturnValue(true);
    render(<CompanyLessons companyId="c1" />);
    await screen.findByText("Keep secrets out of logs.");
    fireEvent.click(screen.getByRole("button", { name: "Remove company-wide lesson: Keep secrets out of logs." }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("boom");
    expect(screen.getByText("Keep secrets out of logs.")).toBeTruthy();
  });

  it("shows a retryable error when the list cannot be read", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply({ error: "boom" }, 500)));
    render(<CompanyLessons companyId="c1" />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Couldn't load company-wide lessons");
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
  });

  it("drops the old company's lessons when the company changes, even if the new read fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("/companies/c1/")) return reply({ lessons: [{ text: "Company one's lesson.", approvedAt: ago(3) }] });
        if (url.includes("/companies/c2/")) return reply({ lessons: [{ text: "Company two's lesson.", approvedAt: ago(2) }] });
        return reply({ error: "boom" }, 500);
      }),
    );
    const r = render(<CompanyLessons companyId="c1" />);
    await screen.findByText("Company one's lesson.");
    r.rerender(<CompanyLessons companyId="c2" />);
    await screen.findByText("Company two's lesson.");
    expect(screen.queryByText("Company one's lesson.")).toBeNull();
    r.rerender(<CompanyLessons companyId="c3" />);
    await screen.findByRole("alert");
    expect(screen.queryByText("Company one's lesson.")).toBeNull();
    expect(screen.queryByText("Company two's lesson.")).toBeNull();
  });
});

describe("ordinary wiki pages (BOS-3517)", () => {
  const company: Company = { id: "c1", name: "Boss Man Co", mission: null, paused: false, agents: [] };
  const pages = [{ id: "w1", slug: "guide", folder: "", title: "Guide", ticketId: null, updatedAt: new Date().toISOString(), updatedBy: "Zippy" }];
  const base = { id: "w1", slug: "guide", folder: "", title: "Guide", body: "Now follow these steps.", updatedAt: new Date().toISOString(), updatedBy: "Zippy", createdAt: ago(5), revisions: [], tickets: [] };

  const setup = (detail: object) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("/wiki/guide")) return reply(detail);
        if (url.includes("/wiki-semantic")) return reply({ enabled: false, baseUrl: "", model: "", dims: 768, secretId: null });
        if (url.includes("/api/secrets")) return reply([]);
        if (url.includes("/wiki")) return reply(pages);
        return reply([]);
      }),
    );
  };

  for (const [name, extra] of [
    ["the field is absent", {}],
    ["an older server sends companyLessons: []", { companyLessons: [] }],
  ] as const) {
    it(`shows the page body, not the lessons card, when ${name}`, async () => {
      setup({ ...base, ...extra });
      render(<Wiki companies={[company]} companyId="c1" slug="guide" go={() => {}} />);
      expect(await screen.findByText("Now follow these steps.", {}, { timeout: 15_000 })).toBeTruthy();
      expect(screen.queryByTestId("company-lessons")).toBeNull();
    }, 45_000);
  }
});
