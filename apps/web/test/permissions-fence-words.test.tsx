// @vitest-environment jsdom
// BOS-3648: Settings → Permissions names the fence choices in plain words, with no ticket number.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Company } from "../src/api";
import { FenceSetting } from "../src/pages/settings/Permissions";
import { stubFetchByUrl } from "./stub-fetch";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const company = { id: "c1", name: "App Co", fenceMode: "off" } as unknown as Company;

describe("the agent fence choices (BOS-3648)", () => {
  it("offers Enforce with the reason in plain words and no ticket number", async () => {
    stubFetchByUrl({ "/api/companies/c1/runner": { registered: false } });
    render(<FenceSetting company={company} onChanged={() => {}} />);
    const choice = await screen.findByRole("option", { name: /Enforce: not available yet/ });
    expect(choice.textContent!.trim()).toBe("Enforce: not available yet (waiting for a security fix)");
    expect(choice.closest("select")!.textContent).not.toContain("BOS-");
  });
});

describe("a fence that doesn't work (BOS-5076)", () => {
  const show = (fence: object, chatgpt = false) => {
    const other = { proven: true, runWithout: false, keptStopped: false };
    stubFetchByUrl({ "/api/companies/c1/runner": { registered: true, sandbox: { level: "unavailable", missing: [], probe: null }, safety: { fence: { proven: false, runWithout: false, keptStopped: false, ...fence }, guard: other, chatgpt } } });
    const view = render(<FenceSetting company={company} onChanged={() => {}} />);
    return () => view.container.textContent!;
  };
  const stopped = "The agent fence isn't working on this machine, so agents are stopped. You can still chat with the CEO.";

  it("says agents are stopped, where the choices are, and nothing that reads as if they run", async () => {
    const text = show({ keptStopped: true });
    await screen.findByTestId("fence-choose-off");
    expect(text()).toContain(`${stopped} To see your choices, open Settings → Server and runner → Runner.`);
    expect(text()).toContain("The list below shows Off, but agents stay stopped until you confirm it.");
    expect(text()).not.toMatch(/Agent runs are not isolated|Nobody chose Off|You chose Off|ChatGPT|host can't|Landlock, or/);
    expect(screen.getByRole("option", { name: /Watch/ }).textContent).toBe("Watch: not available, because the fence isn't working on this machine");
  });

  it("warns of the ChatGPT sign-out only when signed in", async () => {
    const text = show({}, true);
    await screen.findByTestId("fence-choose-off");
    expect(text()).toContain(`${stopped} Your next chat with the CEO signs you out of ChatGPT, because that chat works outside the fence. To see your choices`);
  });

  it("says what an agent could read once the owner chose to run without it", async () => {
    const text = show({ runWithout: true });
    await vi.waitFor(() => expect(text()).toContain("you chose to run agents without it. An agent could read the key this runner uses, App Co's git login, and other agents' work and keys while they run. To stop agents, open Settings → Server and runner → Runner."));
    expect(screen.queryByTestId("fence-choose-off")).toBeNull();
    expect(text()).not.toContain("so agents are stopped");
  });
});
