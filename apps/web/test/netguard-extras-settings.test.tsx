// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ADDRESS_GUARD_UNPROVEN, ADDRESS_OPEN_ALLOWS, ADDRESS_SSH_ALLOWS, ADDRESS_WHILE_GUARD_OPEN } from "@boss-man/shared";
import { NetguardAllow } from "../src/pages/Settings";
import { stubFetchByUrl } from "./stub-fetch";

// Settings → Server and runner → This server → Network guard → Extra addresses for a company (BOS-3267): the owner opens one
// home-network address for one company, sees how long it takes, and can close it again. Addresses are made-up examples.

afterEach(cleanup);

const COMPANIES = [
  { id: "c1", name: "Stainbeck" },
  { id: "c2", name: "Acme" },
];
const LIMITS = { perCompany: 20, noteLength: 80 };
const report = { report: { mode: "auto", automatic: [], entries: [], lineCanGo: false, extras: [], env: null, warnings: [] } };
const extra = (over: Record<string, unknown> = {}) => ({ id: "x1", companyId: "c1", company: "Stainbeck", address: "192.168.1.50:8443", note: "NAS API", trusted: true, notAllowed: null, ...over });

describe("Extra addresses for a company", () => {
  it("lists each address with its company and note, and says when the guard drops one", async () => {
    stubFetchByUrl({
      "/api/netguard-allow": report,
      "/api/netguard-extras": { extras: [extra(), extra({ id: "x2", companyId: "c2", company: "Acme", address: "ha.example.com:8123", note: "", trusted: false, notAllowed: "Not allowed. It points at a private address." })], companies: COMPANIES, limits: LIMITS },
    });
    render(<NetguardAllow />);
    const list = await screen.findByTestId("netguard-extras-list");
    expect(list.textContent).toContain("192.168.1.50:8443");
    expect(list.textContent).toContain("for Stainbeck");
    expect(list.textContent).toContain("NAS API");
    expect(screen.getByTestId("netguard-extra-not-allowed").textContent).toContain("Not allowed");
    expect(screen.getByText("Extra addresses for a company")).toBeTruthy();
  });

  it("adds an address for the picked company and tells the owner it is live in about 15 seconds", async () => {
    const f = stubFetchByUrl({
      "/api/netguard-allow": report,
      "/api/netguard-extras": { extras: [], companies: COMPANIES, limits: LIMITS },
      "/api/companies/c2/netguard-extras": (_url: string, init?: RequestInit) => ({ added: ["192.168.1.60:80", "192.168.1.60:443"], sync: "sent", seen: JSON.parse(String(init?.body)) }),
    });
    render(<NetguardAllow />);
    await screen.findByTestId("netguard-extras-empty");
    fireEvent.change(screen.getByLabelText("Company"), { target: { value: "c2" } });
    fireEvent.change(screen.getByLabelText("Address and port"), { target: { value: "192.168.1.60:80,443" } });
    fireEvent.change(screen.getByLabelText("Note (optional)"), { target: { value: "Router" } });
    fireEvent.click(screen.getByRole("button", { name: "Add address" }));
    const status = await screen.findByRole("status");
    expect(status.textContent).toContain("Opened 192.168.1.60:80, 192.168.1.60:443");
    expect(status.textContent).toContain("within about 15 seconds");
    const post = f.mock.calls.find(([u]) => String(u).includes("/api/companies/c2/netguard-extras"));
    expect(JSON.parse(String(post?.[1]?.body))).toEqual({ address: "192.168.1.60:80,443", note: "Router", confirmDockerRange: false });
    expect((screen.getByLabelText("Address and port") as HTMLInputElement).value).toBe("");
  });

  it("shows the server's plain reason when an address is refused", async () => {
    stubFetchByUrl({
      "/api/netguard-allow": report,
      "/api/netguard-extras": { extras: [], companies: COMPANIES, limits: LIMITS },
      "/api/companies/c1/netguard-extras": () => new Response(JSON.stringify({ error: "refused", message: "Wildcards are not allowed. Add one address at a time." }), { status: 400, headers: { "content-type": "application/json" } }),
    });
    render(<NetguardAllow />);
    await screen.findByTestId("netguard-extras-empty");
    fireEvent.change(screen.getByLabelText("Address and port"), { target: { value: "*.example.com:80" } });
    fireEvent.click(screen.getByRole("button", { name: "Add address" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Wildcards are not allowed");
  });

  it("asks for the tick only when the server says the address is in Docker's range, then sends it", async () => {
    let calls = 0;
    const f = stubFetchByUrl({
      "/api/netguard-allow": report,
      "/api/netguard-extras": { extras: [], companies: COMPANIES, limits: LIMITS },
      "/api/companies/c1/netguard-extras": (_url: string, init?: RequestInit) => {
        calls++;
        if (!JSON.parse(String(init?.body)).confirmDockerRange) return new Response(JSON.stringify({ error: "needs_confirm", message: "This address is in a range Docker also uses. Tick the box to confirm it is a real device." }), { status: 409, headers: { "content-type": "application/json" } });
        return { added: ["172.20.0.9:80"], sync: "later" };
      },
    });
    render(<NetguardAllow />);
    await screen.findByTestId("netguard-extras-empty");
    expect(screen.queryByLabelText(/real device on my network/)).toBeNull();
    fireEvent.change(screen.getByLabelText("Address and port"), { target: { value: "172.20.0.9:80" } });
    fireEvent.click(screen.getByRole("button", { name: "Add address" }));
    await screen.findByRole("alert");
    fireEvent.click(await screen.findByLabelText(/real device on my network/));
    fireEvent.click(screen.getByRole("button", { name: "Add address" }));
    const status = await screen.findByRole("status");
    expect(status.textContent).toContain("saved, but the runner couldn't be reached");
    expect(calls).toBe(2);
    expect(f).toHaveBeenCalled();
  });

  it("says next to the address field what opening an address allows, including an ssh port (BOS-4438)", async () => {
    stubFetchByUrl({
      "/api/netguard-allow": report,
      "/api/netguard-extras": { extras: [], companies: COMPANIES, limits: LIMITS },
    });
    render(<NetguardAllow />);
    const hint = await screen.findByTestId("netguard-extras-allows");
    expect(hint.textContent).toContain(ADDRESS_OPEN_ALLOWS);
    expect(hint.textContent).toContain(ADDRESS_SSH_ALLOWS);
    expect(hint.textContent).toMatch(/port forwarding, a SOCKS proxy/);
    const field = screen.getByLabelText("Address and port");
    expect(field.getAttribute("aria-describedby")).toBe("netguard-extra-address-hint");
  });

  it("says an added address changes nothing while the guard is off, and keeps the line above the lists (BOS-4438)", async () => {
    stubFetchByUrl({
      "/api/netguard-allow": { report: { ...report.report, mode: "off" } },
      "/api/netguard-extras": { extras: [], companies: COMPANIES, limits: LIMITS },
    });
    render(<NetguardAllow />);
    expect((await screen.findByTestId("netguard-extras-guard-open")).textContent).toBe(ADDRESS_WHILE_GUARD_OPEN);
    expect(screen.getByText("The network guard is turned off (BOSSMAN_NETGUARD=off), so these lists aren't used.")).toBeTruthy();
  });

  it("goes by the picked company's own runner: one guarded, one with no proven guard (BOS-4438)", async () => {
    stubFetchByUrl({
      "/api/netguard-allow": { report: { ...report.report, mode: "auto", guardUnavailable: ["c2"] } },
      "/api/netguard-extras": { extras: [], companies: COMPANIES, limits: LIMITS },
    });
    render(<NetguardAllow />);
    await screen.findByTestId("netguard-extras-empty");
    const company = screen.getByLabelText("Company");
    // Stainbeck (c1) is picked first and its runner is guarded, so an added address does open something there.
    expect((company as HTMLSelectElement).value).toBe("c1");
    expect(screen.queryByTestId("netguard-extras-guard-open")).toBeNull();
    fireEvent.change(company, { target: { value: "c2" } });
    expect(screen.getByTestId("netguard-extras-guard-open").textContent).toBe(ADDRESS_GUARD_UNPROVEN);
    fireEvent.change(company, { target: { value: "c1" } });
    expect(screen.queryByTestId("netguard-extras-guard-open")).toBeNull();
  });

  it("removes an address and says it closes within about 15 seconds", async () => {
    let gone = false;
    stubFetchByUrl({
      "/api/netguard-allow": report,
      "/api/netguard-extras": () => ({ extras: gone ? [] : [extra()], companies: COMPANIES, limits: LIMITS }),
      "/api/netguard-extras/x1": () => {
        gone = true;
        return { removed: "192.168.1.50:8443", sync: "sent" };
      },
    });
    render(<NetguardAllow />);
    fireEvent.click(await screen.findByRole("button", { name: "Remove 192.168.1.50:8443 for Stainbeck" }));
    expect((await screen.findByRole("status")).textContent).toContain("Closed 192.168.1.50:8443 for Stainbeck");
    await waitFor(() => expect(screen.queryByTestId("netguard-extras-list")).toBeNull());
  });
});
