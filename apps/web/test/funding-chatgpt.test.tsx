// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CHATGPT_BLOCKED_WORDS, CHATGPT_ERRORS, CHATGPT_REASON_WORDS, CHATGPT_REVOKE_BY_HAND, type ChatgptRunner } from "@boss-man/shared";
import { ChatgptAccount } from "../src/components/ChatgptAccount";
import { stubFetchByUrl } from "./stub-fetch";

// BOS-4885: signing in with ChatGPT from an OpenAI subscription's card. What the owner can press and when, what each press sends,
// and that every state the server knows reads as a plain sentence.

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
const runner = (over: Partial<ChatgptRunner> = {}): ChatgptRunner => ({
  companyId: "c1", companyName: "App Co", state: "signed_out", words: null, email: null, consentAt: null, renewedAt: null, readAt: null, otherAccount: null, blocked: null, ...over,
});
const signedIn = (over: Partial<ChatgptRunner> = {}) => runner({ state: "signed_in", email: "owner@example.com", consentAt: at(60), renewedAt: at(30), readAt: at(5), ...over });
const refusal = (message: string) => new Response(JSON.stringify({ error: "chatgpt_signin", message }), { status: 409, headers: { "content-type": "application/json" } });

const CHATGPT_CONSENT_LABEL = "Agents may use my ChatGPT plan when I'm not here";
const LINK = "https://auth.example.com/authorize?state=made-up";
const PASTED = "http://127.0.0.1:50123/auth/callback?code=made-up&state=made-up";

/** The page against a server that remembers what it was sent. */
function show(runners: () => ChatgptRunner[], answers: Record<string, unknown> = {}) {
  const sent: Array<{ what: string; body: unknown }> = [];
  const post = (what: string, usual: unknown) => (_url: string, init?: RequestInit) => {
    sent.push({ what, body: JSON.parse(String(init?.body)) });
    const a = answers[what] ?? usual;
    return typeof a === "function" ? (a as () => unknown)() : a;
  };
  const base = "/api/funding-sources/f1/chatgpt";
  stubFetchByUrl({
    [base]: () => ({ runners: runners() }),
    [`${base}/signin`]: post("signin", { url: LINK, expiresAt: new Date(Date.now() + 15 * 60_000).toISOString() }),
    [`${base}/callback`]: post("callback", { email: "owner@example.com" }),
    [`${base}/signout`]: post("signout", { told: true }),
    [`${base}/check`]: post("check", { ok: true }),
  });
  render(<ChatgptAccount source={{ id: "f1" }} />);
  return sent;
}
const button = (name: string) => screen.queryByRole("button", { name }) as HTMLButtonElement | null;
const pasteBox = () => screen.queryByLabelText("Address of the page that didn't load") as HTMLInputElement | null;

describe("signing in with ChatGPT on the Funding card (BOS-4885)", () => {
  it("asks for the tick first, gives ChatGPT's link, and sends the pasted address back", async () => {
    let now = [runner()];
    const sent = show(() => now, {
      callback: () => {
        now = [signedIn()];
        return { email: "owner@example.com" };
      },
    });
    expect(await screen.findByText("Not signed in yet")).toBeTruthy();
    expect(screen.getByText("Agents can't use this plan yet.")).toBeTruthy();
    expect(button("Continue with ChatGPT")!.disabled).toBe(true);
    expect(pasteBox()).toBeNull();

    fireEvent.click(screen.getByLabelText(CHATGPT_CONSENT_LABEL));
    fireEvent.click(button("Continue with ChatGPT")!);
    const link = await screen.findByRole("link", { name: "ChatGPT's sign-in page" });
    expect(link.getAttribute("href")).toBe(LINK);
    expect(screen.getByText(/The page after that won't load\. That's expected/)).toBeTruthy();
    expect(sent).toEqual([{ what: "signin", body: { companyId: "c1", unattendedConsent: true } }]);

    expect(button("Finish sign-in")!.disabled).toBe(true);
    fireEvent.change(pasteBox()!, { target: { value: PASTED } });
    fireEvent.click(button("Finish sign-in")!);
    expect(await screen.findByText("Signed in as owner@example.com.")).toBeTruthy();
    expect(sent[1]).toEqual({ what: "callback", body: { companyId: "c1", address: PASTED } });
    expect(await screen.findByText("Signed in with ChatGPT")).toBeTruthy();
    // The box is gone, and with it the address, which held a one-time code.
    expect(pasteBox()).toBeNull();
    expect(document.body.innerHTML).not.toContain("made-up");
    expect(button("Continue with ChatGPT")).toBeNull();
    expect(screen.queryByLabelText(CHATGPT_CONSENT_LABEL)).toBeNull();
  });

  it("taking the tick away stops the button again", async () => {
    show(() => [runner()]);
    const tick = await screen.findByLabelText(CHATGPT_CONSENT_LABEL);
    expect(screen.queryByText("App Co")).toBeNull();
    fireEvent.click(tick);
    expect(button("Continue with ChatGPT")!.disabled).toBe(false);
    fireEvent.click(tick);
    expect(button("Continue with ChatGPT")!.disabled).toBe(true);
  });

  it("a wrong address says so and keeps the link and the box, and another account gets a fresh link", async () => {
    const sent = show(() => [runner()], { callback: () => refusal(CHATGPT_ERRORS.not_the_address) });
    fireEvent.click(await screen.findByLabelText(CHATGPT_CONSENT_LABEL));
    fireEvent.click(button("Continue with ChatGPT")!);
    await screen.findByRole("link", { name: "ChatGPT's sign-in page" });
    fireEvent.change(pasteBox()!, { target: { value: "https://example.com" } });
    fireEvent.click(button("Finish sign-in")!);
    expect((await screen.findByRole("alert")).textContent).toBe(CHATGPT_ERRORS.not_the_address);
    expect(screen.getByRole("link", { name: "ChatGPT's sign-in page" })).toBeTruthy();
    fireEvent.click(button("Use a different account")!);
    await waitFor(() => expect(sent.at(-1)).toEqual({ what: "signin", body: { companyId: "c1", unattendedConsent: true, freshAccount: true } }));
    await waitFor(() => expect(pasteBox()!.value).toBe(""));
  });

  it("signed in: who, when it was checked and renewed, what was agreed; Check now and Disconnect work", async () => {
    let now = [signedIn()];
    const sent = show(() => now, {
      signout: () => {
        now = [runner()];
        return { told: false };
      },
    });
    expect(await screen.findByText("owner@example.com")).toBeTruthy();
    expect(screen.getByText(/^Checked /)).toBeTruthy();
    expect(screen.getByText(/The runner renews the sign-in by itself; last time .* You said on .* that agents may use the plan when you're not here\./)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Manage usage on ChatGPT" }).getAttribute("href")).toBe("https://chatgpt.com/settings/usage");
    fireEvent.click(button("Check now")!);
    await waitFor(() => expect(sent).toEqual([{ what: "check", body: { companyId: "c1" } }]));
    await waitFor(() => expect(button("Disconnect")!.disabled).toBe(false));
    fireEvent.click(button("Disconnect")!);
    // OpenAI couldn't be told, so the owner is told what is left to do; the agreement goes with the sign-in.
    expect(await screen.findByText(new RegExp(`^Disconnected: .*${CHATGPT_REVOKE_BY_HAND}$`))).toBeTruthy();
    expect(await screen.findByText("Not signed in yet")).toBeTruthy();
    expect((screen.getByLabelText(CHATGPT_CONSENT_LABEL) as HTMLInputElement).checked).toBe(false);
  });

  it("a sign-in that stopped says why and offers the way back with one press, the agreement still standing", async () => {
    show(() => [signedIn({ state: "sign_in_again", words: CHATGPT_REASON_WORDS.expired })]);
    expect(await screen.findByText("Sign in again")).toBeTruthy();
    expect(screen.getByText(CHATGPT_REASON_WORDS.expired)).toBeTruthy();
    expect(button("Continue with ChatGPT")!.disabled).toBe(false);
    expect(button("Use a different account")!.disabled).toBe(false);
    expect(button("Disconnect")).toBeTruthy();
  });

  it.each(["offline", "old_runner", "fence_off", "no_fence"] as const)("can't sign in while the runner is %s, and says why before the owner tries", async (blocked) => {
    show(() => [runner({ blocked })]);
    fireEvent.click(await screen.findByLabelText(CHATGPT_CONSENT_LABEL));
    expect(screen.getByText(CHATGPT_BLOCKED_WORDS[blocked])).toBeTruthy();
    expect(button("Continue with ChatGPT")!.disabled).toBe(true);
  });

  it("signed in with the fence off: says the sign-in goes, and Disconnect still works", async () => {
    show(() => [signedIn({ blocked: "fence_off" })]);
    expect(await screen.findByText(/the runner removes this sign-in before an agent works outside the fence/)).toBeTruthy();
    expect(button("Disconnect")!.disabled).toBe(false);
  });

  it("names each company only when there is more than one, and each signs in on its own", async () => {
    const sent = show(() => [runner(), runner({ companyId: "c2", companyName: "Shop Co", otherAccount: "ChatGPT Pro" })]);
    const app = await screen.findByRole("group", { name: "ChatGPT sign-in for App Co" });
    const shop = screen.getByRole("group", { name: "ChatGPT sign-in for Shop Co" });
    expect(within(app).getByText("App Co")).toBeTruthy();
    expect(within(shop).getByText(/Shop Co's runner is signed in with ChatGPT for ChatGPT Pro/)).toBeTruthy();
    expect((within(shop).getByRole("button", { name: "Continue with ChatGPT" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(app).getByLabelText(CHATGPT_CONSENT_LABEL));
    fireEvent.click(within(app).getByRole("button", { name: "Continue with ChatGPT" }));
    await waitFor(() => expect(sent).toEqual([{ what: "signin", body: { companyId: "c1", unattendedConsent: true } }]));
  });

  it("no runner yet: says where to set one up", async () => {
    show(() => []);
    expect(await screen.findByText(/There is no runner yet\. Set one up in Settings → Server and runner/)).toBeTruthy();
    expect(button("Continue with ChatGPT")).toBeNull();
  });
});
