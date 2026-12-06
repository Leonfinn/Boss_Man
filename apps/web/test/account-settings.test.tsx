// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Account } from "../src/pages/Settings";

// The Account page (BOS-2159). Passwords here are made up.

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

describe("Account settings", () => {
  it("keeps Change password off until the new one is long enough and typed twice", () => {
    render(<Account />);
    const button = screen.getByRole("button", { name: "Change password" }) as HTMLButtonElement;
    type("Current password", "old made-up password");
    type("New password", "short");
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(screen.getAllByText(/Too short/).length).toBeGreaterThan(0);
    type("New password", "a long enough new one");
    type("New password again", "something different");
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(screen.getAllByText(/not the same/).length).toBeGreaterThan(0);
    type("New password again", "a long enough new one");
    expect(button.getAttribute("aria-disabled")).toBeNull();
  });

  // BOS-3808: errors are tied to their fields and announced; the button stays reachable by Tab and says what is missing.
  it("ties each error to its field and announces it politely", () => {
    render(<Account />);
    const live = screen.getByRole("status");
    expect(live.textContent).toBe("");
    type("New password", "abc");
    type("New password again", "abd");
    const fresh = screen.getByLabelText("New password");
    const again = screen.getByLabelText("New password again");
    expect(fresh.getAttribute("aria-invalid")).toBe("true");
    expect(again.getAttribute("aria-invalid")).toBe("true");
    expect(document.getElementById(fresh.getAttribute("aria-describedby")!)?.textContent).toMatch(/Too short/);
    expect(document.getElementById(again.getAttribute("aria-describedby")!)?.textContent).toMatch(/not the same/);
    expect(live.textContent).toMatch(/Too short.*not the same/);
    type("New password", "a long enough new one");
    type("New password again", "a long enough new one");
    expect(fresh.getAttribute("aria-invalid")).toBeNull();
    expect(fresh.getAttribute("aria-describedby")).toBeNull();
    expect(again.getAttribute("aria-invalid")).toBeNull();
    expect(live.textContent).toBe("");
  });

  it("keeps Change password focusable, says what is missing, and a press goes to the first missing field", () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    render(<Account />);
    const button = screen.getByRole("button", { name: "Change password" }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    expect(button.tabIndex).toBe(0);
    expect(button.getAttribute("aria-disabled")).toBe("true");
    const why = () => document.getElementById(button.getAttribute("aria-describedby")!)?.textContent;
    expect(why()).toBe("Still needed: the current password; a new password of at least 12 characters; the same new password typed again.");
    type("Current password", "old made-up password");
    type("New password", "a long enough new one");
    expect(why()).toBe("Still needed: the same new password typed again.");
    fireEvent.click(button);
    expect(document.activeElement).toBe(screen.getByLabelText("New password again"));
    expect(fetch).not.toHaveBeenCalled();
    type("New password again", "a long enough new one");
    expect(button.getAttribute("aria-describedby")).toBeNull();
  });

  it("posts the change, says how many devices were signed out and clears the boxes", async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => (calls.push({ url, body: JSON.parse(String(init?.body)) }), json({ ok: true, signedOut: 2 }))));
    render(<Account />);
    type("Current password", "old made-up password");
    type("New password", "a long enough new one");
    type("New password again", "a long enough new one");
    fireEvent.click(screen.getByRole("button", { name: "Change password" }));
    expect(await screen.findByText(/Password changed\. 2 other devices signed out\./)).toBeTruthy();
    expect(calls).toEqual([{ url: "/api/account/password", body: { currentPassword: "old made-up password", newPassword: "a long enough new one" } }]);
    expect((screen.getByLabelText("Current password") as HTMLInputElement).value).toBe("");
  });

  it("shows the server's reason when the current password is wrong", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ error: "wrong_current_password", message: "The current password is not right." }, 403)));
    render(<Account />);
    type("Current password", "wrong made-up password");
    type("New password", "a long enough new one");
    type("New password again", "a long enough new one");
    fireEvent.click(screen.getByRole("button", { name: "Change password" }));
    expect(await screen.findByText(/current password is not right/)).toBeTruthy();
  });

  it("signs out other devices with one press", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => (calls.push(url), json({ ok: true, signedOut: 1 }))));
    render(<Account />);
    fireEvent.click(screen.getByRole("button", { name: "Sign out other devices" }));
    expect(await screen.findByText("1 other device signed out.")).toBeTruthy();
    expect(calls).toEqual(["/api/account/sign-out-others"]);
  });
});
