// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Company } from "../src/api";
import { DeleteCompany } from "../src/pages/settings/DeleteCompany";
import { stubFetchByUrl } from "./stub-fetch";

// BOS-3869: Settings → Delete a company. Company names here are made up.

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const co = (id: string, name: string) => ({ id, name }) as Company;
const here = co("c1", "Main Co");
const trial = co("c2", "Trial Co");
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
const now = () => new Date().toISOString();

describe("Delete a company", () => {
  it("never offers the company you're in, and says so when it is the only other one", () => {
    stubFetchByUrl({ "/api/company-deletes": { pending: [] } });
    const { unmount } = render(<DeleteCompany companies={[here]} current={here} onChanged={() => {}} />);
    expect(screen.getByText(/only company, so there is nothing to delete/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Delete/ })).toBeNull();
    unmount();
    render(<DeleteCompany companies={[here, trial]} current={here} onChanged={() => {}} />);
    const options = [...(screen.getByLabelText("Company to delete") as HTMLSelectElement).options].map((o) => o.textContent);
    expect(options).toEqual(["Choose a company", "Trial Co"]);
  });

  it("names the company, lists what goes and what stays, and holds Delete until the exact name is typed", async () => {
    const fetchMock = stubFetchByUrl({
      "/api/company-deletes": { pending: [] },
      "/api/companies/c2": (_url: string, init?: RequestInit) => json({ name: "Trial Co", freedBytes: 3 * 1024 ** 2, folderLeft: false }, init?.method === "DELETE" ? 200 : 405),
    });
    const onChanged = vi.fn();
    render(<DeleteCompany companies={[here, trial]} current={here} onChanged={onChanged} />);
    fireEvent.change(screen.getByLabelText("Company to delete"), { target: { value: "c2" } });
    expect(screen.getByText("Deleting Trial Co removes, for good:")).toBeTruthy();
    for (const goes of [/tickets, wiki pages, runs, agents/, /secrets granted to it/, /runner and network guard containers/]) expect(screen.getByText(goes)).toBeTruthy();
    for (const stays of [/^your other companies;$/,/shared funding sources and secrets/, /database backups/]) expect(screen.getByText(stays)).toBeTruthy();

    const button = screen.getByRole("button", { name: "Delete Trial Co" });
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(document.getElementById(button.getAttribute("aria-describedby")!)?.textContent).toBe("Type Trial Co exactly to confirm.");
    fireEvent.change(screen.getByLabelText("Type the company's name to confirm"), { target: { value: "trial co" } });
    fireEvent.click(button);
    // Pressed while not ready: nothing is sent, and focus goes to the name.
    expect(fetchMock.stub.calls.filter((c) => c.startsWith("DELETE"))).toEqual([]);
    expect(document.activeElement?.id).toBe("delete-company-name");

    fireEvent.change(screen.getByLabelText("Type the company's name to confirm"), { target: { value: "Trial Co" } });
    expect(button.getAttribute("aria-disabled")).toBeNull();
    fireEvent.click(button);
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Trial Co is deleted. 3 MB of disk was freed."));
    expect(fetchMock.stub.calls).toContain("DELETE /api/companies/c2");
    const sent = fetchMock.mock.calls.find(([, init]) => init?.method === "DELETE")![1]!;
    expect(JSON.parse(String(sent.body))).toEqual({ name: "Trial Co" });
    expect(onChanged).toHaveBeenCalled();
  });

  it("shows a delete that stopped halfway with its step and reason, and Try again sends it again", async () => {
    let tries = 0;
    stubFetchByUrl({
      "/api/company-deletes": () => ({ pending: tries ? [] : [{ companyId: "c2", name: "Trial Co", startedAt: now(), step: "removing its runner and its folder on the server", error: "Couldn't reach the launcher", running: false }] }),
      "/api/companies/c2": () => (tries++, json({ name: "Trial Co", freedBytes: 0, folderLeft: true })),
    });
    render(<DeleteCompany companies={[here, trial]} current={here} onChanged={() => {}} />);
    await waitFor(() => expect(screen.getByRole("heading", { name: "Deleting Trial Co didn't finish" })).toBeTruthy());
    expect(screen.getByText(/It stopped at removing its runner and its folder on the server: Couldn't reach the launcher\. The company is paused meanwhile/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Keep this company" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toMatch(/^Trial Co is deleted\. Its folder on the server is removed when the launcher is next updated/));
    expect(tries).toBe(1);
  });

  it("shows a delete that is still running as progress, not as failed, and offers no Try again", async () => {
    stubFetchByUrl({
      "/api/company-deletes": { pending: [{ companyId: "c2", name: "Trial Co", startedAt: now(), step: "removing its runner and its folder on the server", error: null, running: true }] },
    });
    render(<DeleteCompany companies={[here, trial]} current={here} onChanged={() => {}} />);
    await waitFor(() => expect(screen.getByRole("heading", { name: "Deleting Trial Co…" })).toBeTruthy());
    expect(screen.getByText(/It is at: removing its runner and its folder on the server\./)).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Deleting Trial Co didn't finish" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("Keep this company resumes the company and cancels its delete, and the message stays after its card goes", async () => {
    const urls: Array<{ url: string; body: unknown }> = [];
    let kept = false;
    stubFetchByUrl({
      "/api/company-deletes": () => ({ pending: kept ? [] : [{ companyId: "c2", name: "Trial Co", startedAt: now(), step: "removing its runner and its folder on the server", error: "Couldn't reach the launcher", running: false }] }),
      "/api/companies/c2/pause": (url: string, init?: RequestInit) => {
        urls.push({ url, body: JSON.parse(String(init?.body)) });
        kept = true;
        return json({ paused: false });
      },
    });
    render(<DeleteCompany companies={[here, trial]} current={here} onChanged={() => {}} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Keep this company" })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Keep this company" }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Trial Co is kept and resumed. Its delete was cancelled."));
    // The server's reload returns no stuck delete, as it does once the marker is cleared: the card is gone and the message stays.
    await waitFor(() => expect(screen.queryByRole("heading", { name: "Deleting Trial Co didn't finish" })).toBeNull());
    expect(screen.getByRole("status").textContent).toBe("Trial Co is kept and resumed. Its delete was cancelled.");
    expect(urls).toEqual([{ url: "/api/companies/c2/pause", body: { paused: false } }]);
  });

  it("says when a hand-registered runner's container and folder stay on the server", async () => {
    stubFetchByUrl({
      "/api/company-deletes": { pending: [] },
      "/api/companies/c2": (_url: string, init?: RequestInit) => json({ name: "Trial Co", freedBytes: 0, folderLeft: false, leftOnHost: true }, init?.method === "DELETE" ? 200 : 405),
    });
    render(<DeleteCompany companies={[here, trial]} current={here} onChanged={() => {}} />);
    fireEvent.change(screen.getByLabelText("Company to delete"), { target: { value: "c2" } });
    fireEvent.change(screen.getByLabelText("Type the company's name to confirm"), { target: { value: "Trial Co" } });
    fireEvent.click(screen.getByRole("button", { name: "Delete Trial Co" }));
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toBe("Trial Co is deleted. Its runner container and folder on the server aren't managed by Boss Man, so they are still there."),
    );
  });

  it("shows the server's refusal", async () => {
    stubFetchByUrl({
      "/api/company-deletes": { pending: [] },
      "/api/companies/c2": () => json({ error: "open_engagements", message: 'It has work open with another company. Close these first: "Design the logo".' }, 409),
    });
    render(<DeleteCompany companies={[here, trial]} current={here} onChanged={() => {}} />);
    fireEvent.change(screen.getByLabelText("Company to delete"), { target: { value: "c2" } });
    fireEvent.change(screen.getByLabelText("Type the company's name to confirm"), { target: { value: "Trial Co" } });
    fireEvent.click(screen.getByRole("button", { name: "Delete Trial Co" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/Design the logo/));
  });
});
