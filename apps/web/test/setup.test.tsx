// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Company } from "../src/api";
import { Setup, SetupChecklist } from "../src/pages/Setup";
import { stubFetchByUrl, type Routes } from "./stub-fetch";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const company: Company = { id: "c1", name: "App Co", mission: "x", paused: false, agents: [] };
const project = { id: "p1", companyId: "c1", name: "Site", repoUrl: "https://github.com/a/b.git", defaultBranch: "main", verifyCommand: null, deepVerifyCommand: null, landing: "merge", gitHost: "github" };

function mock(step: number) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const body = url === "/api/setup-progress" ? { dismissed: false, step, companyId: "c1" } : url.endsWith("/projects") ? [project] : url.endsWith("/setup-checklist") || url.endsWith("/grants") || url === "/api/secrets" ? [] : { standard: [], none: { id: "none", label: "Nothing", command: "", needs: [] }, detected: [], tools: null, error: null };
      return new Response(JSON.stringify(body), { status: 200 });
    }),
  );
}

describe("setup wizard checks", () => {
  it("keeps the check pickers off the project step", async () => {
    mock(1);
    render(<Setup companies={[company]} go={() => {}} onChanged={() => {}} />);
    expect(await screen.findByLabelText("Git repo")).toBeTruthy();
    expect(screen.queryByText("Before merging, Boss Man will")).toBeNull();
    expect(vi.mocked(fetch).mock.calls.some(([u]) => String(u).includes("check-presets"))).toBe(false);
  });

  it("offers them on their own step, without the repo fields", async () => {
    mock(5);
    render(<Setup companies={[company]} go={() => {}} onChanged={() => {}} />);
    expect(await screen.findByText("Before merging, Boss Man will")).toBeTruthy();
    expect(screen.getByText("For high-risk work, also")).toBeTruthy();
    expect(screen.queryByLabelText("Git repo")).toBeNull();
  });

  it("explains how to get a git token, for the project's host only", async () => {
    mock(4);
    render(<Setup companies={[company]} go={() => {}} onChanged={() => {}} />);
    const link = await screen.findByText("How do I get a token?");
    const details = link.closest("details")!;
    expect(details.open).toBe(true); // open by default (BOS-2823)
    expect(screen.getByLabelText("GitHub token steps")).toBeTruthy();
    expect(screen.queryByLabelText("Gitea token steps")).toBeNull();
    expect(details.textContent).toContain("Actions read and write");
  });

  it("never skips a heading level on the git token step (BOS-3841, axe heading-order)", async () => {
    mock(4);
    render(<Setup companies={[company]} go={() => {}} onChanged={() => {}} />);
    await screen.findByText("How do I get a token?");
    const levels = [...document.querySelectorAll("h1, h2, h3, h4, h5, h6")].map((h) => Number(h.tagName[1]));
    expect(levels[0]).toBe(1);
    levels.forEach((l, n) => n && expect(l - levels[n - 1]!).toBeLessThanOrEqual(1));
    expect(screen.getByRole("heading", { name: "GitHub (fine-grained personal access token)" }).tagName).toBe("H2");
  });

  it("is one Git token box: first line, no Credentials form, a test button only once saved (BOS-2823)", async () => {
    mock(4);
    render(<Setup companies={[company]} go={() => {}} onChanged={() => {}} />);
    expect(await screen.findByLabelText("Git token")).toBeTruthy();
    expect(screen.getByText("Lets your agents save their work to your GitHub repository.")).toBeTruthy();
    expect(screen.queryByLabelText("Variable name")).toBeNull();
    expect(screen.queryByRole("button", { name: /Test the token|Test again/ })).toBeNull();
    expect(screen.getByText(/pull request/, { selector: "strong" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Save and test" })).toBeTruthy();
  });

  it("says who gets the git token, and sends that choice with it (BOS-4444)", async () => {
    const writes: Array<{ url: string; body: unknown }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === "POST") writes.push({ url, body: JSON.parse(String(init.body)) });
        const body =
          url === "/api/setup-progress" ? { dismissed: false, step: 4, companyId: "c1" }
          : url.endsWith("/projects") ? [project]
          : url === "/api/secrets" && init?.method === "POST" ? { secret: { id: "s1" }, warnings: [] }
          : [];
        return new Response(JSON.stringify(body), { status: 200 });
      }),
    );
    render(<Setup companies={[company]} go={() => {}} onChanged={() => {}} />);
    fireEvent.change(await screen.findByLabelText("Git token"), { target: { value: "fake-git-token" } });
    expect(screen.getByText(/Agents never see it: Boss Man uses it to save their work/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Save and test" }));
    await vi.waitFor(() => expect(writes.find((w) => w.url === "/api/secrets/s1/grants")?.body).toEqual({ companyId: "c1", envName: "GIT_TOKEN", everyAgent: true }));
  });

  it("with a saved token, Test the token fills in the repo's default branch (BOS-2823)", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push(`${init?.method ?? "GET"} ${url}`);
        const body =
          url === "/api/setup-progress" ? { dismissed: false, step: 4, companyId: "c1" }
          : url.endsWith("/projects") ? [project]
          : url.endsWith("/grants") ? [{ id: "g1", envName: "GIT_TOKEN", secretName: "App Co git token" }]
          : url.endsWith("/check-git-token") ? { ok: true, canPush: true, defaultBranch: "trunk", status: "passed", host: "github", repo: "a/b", message: "The token works: Boss Man can read a/b and save to it." }
          : [];
        return new Response(JSON.stringify(body), { status: 200 });
      }),
    );
    render(<Setup companies={[company]} go={() => {}} onChanged={() => {}} />);
    // No test on record: say so and offer the test.
    expect(await screen.findByText("Not tested yet.")).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "Test the token" }));
    expect(await screen.findByText("The token works: Boss Man can read a/b and save to it.")).toBeTruthy();
    await vi.waitFor(() => expect(calls).toContain("PATCH /api/projects/p1"));
  });
});

function mockDocsLocal() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => new Response(JSON.stringify(url === "/api/setup-progress" ? { dismissed: false, step: 1, companyId: "c1" } : url.endsWith("/projects") ? [{ id: "p1", name: "Market research", repoUrl: null }] : []), { status: 200 })),
  );
}

describe("setup wizard: what will your team work on (BOS-2813)", () => {
  const docsProject = { ...project, repoUrl: null };
  function mockDocs(step: number) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const body = url === "/api/setup-progress" ? { dismissed: false, step, companyId: "c1" } : url.endsWith("/projects") ? [docsProject] : [];
        return new Response(JSON.stringify(body), { status: 200 });
      }),
    );
  }
  it("asks the four purposes on step 2 and keeps the git and checks steps out until the purpose turns them on, 'step 2 of 7'", async () => {
    mockDocs(1);
    render(<Setup companies={[company]} go={() => {}} onChanged={() => {}} />);
    for (const label of ["Code on git", "Documents and wiki", "Homelab and operations", "Media (preview)"]) expect(await screen.findByLabelText(label, { exact: false })).toBeTruthy();
    expect(screen.queryByLabelText("Git repo")).toBeNull();
    expect(screen.queryByText(/Checks before merging/)).toBeNull();
    expect(screen.getByText(/step 2 of 7/)).toBeTruthy();
  });

  it("picking Code stores the purpose and brings the two steps back", async () => {
    const urls: Array<{ url: string; body: unknown }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === "PATCH") urls.push({ url, body: JSON.parse(String(init.body)) });
        const body = url === "/api/setup-progress" ? { dismissed: false, step: 1, companyId: "c1" } : url.endsWith("/projects") ? [docsProject] : [];
        return new Response(JSON.stringify(body), { status: 200 });
      }),
    );
    render(<Setup companies={[company]} go={() => {}} onChanged={() => {}} />);
    fireEvent.click(await screen.findByLabelText("Code on git", { exact: false }));
    expect(await screen.findByLabelText("Git repo")).toBeTruthy();
    expect(screen.getByText(/A git token/)).toBeTruthy();
    expect(urls).toContainEqual({ url: "/api/companies/c1", body: { purpose: "code" } });
  });

  it("goes from the connect and workspace steps straight on to funding without the code steps", async () => {
    mockDocs(3); // saved step numbers keep the old order: 3 is the connect step
    render(<Setup companies={[company]} go={() => {}} onChanged={() => {}} />);
    // The connect step is a closed list of equal rows, so no command or token box shows until a row is opened.
    await screen.findByRole("list", { name: "Ways to connect an agent" });
    // A team that has never used git sees none of these words on the connect step (criterion 5).
    const page = document.body.cloneNode(true) as HTMLElement;
    page.querySelectorAll("code").forEach((c) => c.remove()); // any command a provider's step names
    const wizardText = page.textContent ?? "";
    expect(wizardText).not.toMatch(/\b(repo|branch|merge|merging|token)\b/i);
    fireEvent.click(screen.getByText("Skip this step"));
    expect((await screen.findByRole("heading", { level: 1 })).textContent).toBe("Your agents' workspace");
    fireEvent.click(await screen.findByText("Skip this step"));
    expect((await screen.findByRole("heading", { level: 1 })).textContent).toBe("What pays for the CEO");
  });
});

describe("setup wizard: connect and runner steps (BOS-1495, BOS-2815)", () => {
  const withCeo: Company = { ...company, agents: [{ id: "a1", name: "CEO", role: "ceo", fundingSourceId: null } as Company["agents"][number]] };

  /** The step 3 page answering every write with an id, as the server would. */
  const stubConnect = (calls: Array<{ url: string; method: string; body: unknown }>, extra: (url: string, method: string) => unknown = () => undefined) =>
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : null });
        const body =
          extra(url, method) ??
          (url === "/api/setup-progress" ? { dismissed: false, step: 3, companyId: "c1" }
          : url === "/api/secrets" && method === "POST" ? { secret: { id: "s1" }, warnings: [] }
          : url === "/api/funding-sources" && method === "POST" ? { id: "f1" }
          : url.endsWith("/check-claude") ? { ok: true, status: "passed", message: "Claude Code answered using the setup-token." }
          : url.endsWith("/setup-checklist") || url.endsWith("/grants") || url === "/api/secrets" || url === "/api/funding-sources" ? []
          : {});
        return new Response(JSON.stringify(body), { status: 200 });
      }),
    );

  it("saves the setup token, makes the funding source and points the CEO at it", async () => {
    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    stubConnect(calls);
    render(<Setup companies={[withCeo]} go={() => {}} onChanged={() => {}} />);
    // One row per way to pay; the setup-token row opens its own steps, and nothing else is open.
    await screen.findByRole("list", { name: "Ways to connect an agent" });
    expect(screen.queryByLabelText("The setup token")).toBeNull();
    fireEvent.click(screen.getByText("Claude Pro or Max plan"));
    const box = await screen.findByLabelText("The setup token");
    fireEvent.change(box, { target: { value: "sk-ant-oat01-made-up" } });
    fireEvent.click(screen.getByText("Save and connect"));
    // BOS-5087: saving the plan token runs the real check by itself, without a trip to Settings;
    // its result is the one message shown, not the old "Saved..." line as well.
    expect(await screen.findByText(/Claude answered, so your token works/)).toBeTruthy();
    expect(screen.queryByText(/stored encrypted/)).toBeNull();
    const mine = calls.filter((c) => c.method !== "GET" && c.url !== "/api/setup-progress");
    expect(mine.map((c) => `${c.method} ${c.url}`)).toEqual(["POST /api/secrets", "POST /api/secrets/s1/grants", "POST /api/funding-sources", "PATCH /api/agents/a1", "POST /api/companies/c1/check-claude"]);
    expect(mine[0]!.body).toMatchObject({ kind: "claude_oauth_token" });
    // BOS-4444: the model login goes to every agent as an explicit choice, so a new company's agents can all start in this pass; the step says so.
    expect(mine[1]!.body).toEqual({ companyId: "c1", envName: "CLAUDE_CODE_OAUTH_TOKEN", everyAgent: true });
    expect(screen.getByText(/This login goes to every agent in .*, so each one can start/)).toBeTruthy();
    expect(mine[2]!.body).toMatchObject({ kind: "subscription", provider: "anthropic", secretId: "s1" });
    expect(mine[3]!.body).toEqual({ fundingSourceId: "f1", agentKind: "claude", model: null });
  });

  const allDone = ["company", "project", "runner", "credential", "git", "checks", "funding", "ticket"].map((id) => ({ id, label: id, done: true }));

  it("leaves a company that is already set up alone: connected, no writes, funding step still done", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push(`${init?.method ?? "GET"} ${url}`);
        const body =
          url === "/api/setup-progress" ? { dismissed: false, step: 3, companyId: "c1" }
          : url.endsWith("/grants") ? [{ id: "g1", envName: "CLAUDE_CODE_OAUTH_TOKEN", secretId: "s1", secretName: "App Co Claude setup-token", hint: null, deployTargetId: null, agentIds: [] }]
          : url.endsWith("/setup-checklist") ? allDone
          : [];
        return new Response(JSON.stringify(body), { status: 200 });
      }),
    );
    const funded: Company = { ...company, agents: [{ id: "a1", name: "CEO", role: "ceo", fundingSourceId: "f1" } as Company["agents"][number]] };
    render(<Setup companies={[funded]} go={() => {}} onChanged={() => {}} />);
    expect(await screen.findByText("Connected")).toBeTruthy();
    expect(screen.queryByLabelText("The setup token")).toBeNull();
    expect(screen.getByText("What pays for the CEO").closest("li")!.className).toBe("done");
    expect(calls.filter((c) => !c.startsWith("GET") && !c.startsWith("PUT /api/setup-progress"))).toEqual([]);
  });

  it("skips 'What pays for the CEO' going forward once the token is saved", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        const body =
          url === "/api/setup-progress" ? { dismissed: false, step: 3, companyId: "c1" }
          : url === "/api/secrets" && method === "POST" ? { secret: { id: "s1" }, warnings: [] }
          : url === "/api/funding-sources" && method === "POST" ? { id: "f1" }
          : url.endsWith("/check-claude") ? { ok: true, status: "passed", message: "Claude answered, so your token works." }
          : url.endsWith("/setup-checklist") ? allDone
          : url.endsWith("/projects") ? [project]
          : url.endsWith("/grants") || url === "/api/secrets" ? []
          : url.includes("check-presets") ? { standard: [], none: { id: "none", label: "Nothing", command: "", needs: [] }, detected: [], tools: null, error: null }
          : {};
        return new Response(JSON.stringify(body), { status: 200 });
      }),
    );
    render(<Setup companies={[{ ...company, agents: [{ id: "a1", name: "CEO", role: "ceo", fundingSourceId: null } as Company["agents"][number]] }]} go={() => {}} onChanged={() => {}} />);
    fireEvent.click(await screen.findByText("Claude Pro or Max plan"));
    fireEvent.change(await screen.findByLabelText("The setup token"), { target: { value: "sk-ant-oat01-made-up" } });
    fireEvent.click(screen.getByText("Save and connect"));
    expect(await screen.findByText(/Claude answered, so your token works/)).toBeTruthy();
    fireEvent.click(await screen.findByText(/^Next: /)); // connect -> the agents' workspace
    expect((await screen.findByRole("heading", { level: 1 })).textContent).toBe("Your agents' workspace");
    fireEvent.click(await screen.findByText(/^Next: /)); // workspace -> git token
    expect((await screen.findByRole("heading", { level: 1 })).textContent).toBe("A git token");
    fireEvent.click(await screen.findByText(/^Next: /)); // git token -> checks
    await screen.findByText("Before merging, Boss Man will");
    fireEvent.click(screen.getByText(/^Next: /)); // checks -> would be funding, goes to the first task
    expect((await screen.findByRole("heading", { level: 1 })).textContent).toBe("First task");
  });

  it("shows the runner as one line, with the one thing to do when it is not connected", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const body = url === "/api/setup-progress" ? { dismissed: false, step: 2, companyId: "c1" } : url.endsWith("/runner") ? { registered: false } : [];
        return new Response(JSON.stringify(body), { status: 200 });
      }),
    );
    render(<Setup companies={[company]} go={() => {}} onChanged={() => {}} />);
    expect((await screen.findByTestId("setup-runner-line")).textContent).toContain("not connected");
    expect(screen.getByText("the runner guide").getAttribute("href")).toContain("docs/29-tune-and-troubleshoot.md");
    expect(screen.queryByText("Add-ons")).toBeNull();
    expect(screen.queryByTestId("setup-runner-memory")).toBeNull(); // no launcher line: nothing shown
  });

  it("BOS-1498: says what memory the runner is given and why", async () => {
    const line = "11 GB: 6 agents at once and 1 check, on a 16 GB machine.";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const body = url === "/api/setup-progress" ? { dismissed: false, step: 2, companyId: "c1" } : url.endsWith("/runner") ? { registered: false, launcher: null, memoryLine: line } : [];
        return new Response(JSON.stringify(body), { status: 200 });
      }),
    );
    render(<Setup companies={[company]} go={() => {}} onChanged={() => {}} />);
    expect((await screen.findByTestId("setup-runner-memory")).textContent).toBe(line);
  });

  const runnerWith = async (runner: object) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const body = url === "/api/setup-progress" ? { dismissed: false, step: 2, companyId: "c1" } : url.endsWith("/runner") ? runner : [];
        return new Response(JSON.stringify(body), { status: 200 });
      }),
    );
    render(<Setup companies={[company]} go={() => {}} onChanged={() => {}} />);
    return screen.findByTestId("setup-runner-line");
  };
  const docLink = (testId: string) => screen.getByTestId(testId).querySelector("a")!.getAttribute("href");

  it("BOS-1895: shows the launcher's error with a link to its docs/29 section", async () => {
    await runnerWith({ registered: false, launcher: { slug: "acme", container: null, error: "connect ECONNREFUSED 192.168.1.50:3105" } });
    expect(screen.getByTestId("setup-runner-problem-launcher").textContent).toContain("couldn't reach the launcher, which starts the runner. It said: connect ECONNREFUSED 192.168.1.50:3105");
    expect(docLink("setup-runner-problem-launcher")).toMatch(/docs\/29-tune-and-troubleshoot\.md#the-launcher-cant-be-reached$/);
    expect(screen.getByText("Start the runner")).toBeTruthy(); // the owner can still retry
  });

  it("BOS-1895: shows an exited container and the guard's reason, each with its own link", async () => {
    await runnerWith({ registered: true, connected: false, launcher: { slug: "acme", container: { state: "exited", status: "Exited (1) 2 minutes ago", image: "x", guard: "down", guardReason: "nft rules did not load in 20 s" } } });
    expect(screen.getByTestId("setup-runner-problem-container").textContent).toContain(`The runner's container is exited (Docker says "Exited (1) 2 minutes ago").`);
    expect(docLink("setup-runner-problem-container")).toMatch(/#the-runners-container-has-stopped$/);
    expect(screen.getByTestId("setup-runner-problem-guard").textContent).toContain("network guard didn't start: nft rules did not load in 20 s");
    expect(docLink("setup-runner-problem-guard")).toMatch(/#the-runners-network-guard-wont-start$/);
    expect(screen.queryByTestId("setup-runner-problem-launcher")).toBeNull();
  });

  it("BOS-1895: keeps today's line while a launched runner is only starting", async () => {
    const line = await runnerWith({ registered: false, launcher: { slug: "acme", container: { state: "running", status: "Up 3 seconds", image: "x", guard: "on" } } });
    expect(line.textContent).toContain("The runner is not connected yet.");
    expect(screen.queryByTestId("setup-runner-problems")).toBeNull();
  });

  it("BOS-1895: shows no problems once the runner is connected", async () => {
    const line = await runnerWith({ registered: true, connected: true, launcher: { slug: "acme", container: { state: "running", status: "Up", image: "x", guardReason: "old reason" }, error: "stale" } });
    expect(line.textContent).toContain("The runner is connected.");
    expect(screen.queryByTestId("setup-runner-problems")).toBeNull();
  });
});

describe("docs/29 anchors the runner step links to (BOS-1895)", () => {
  it("each anchor matches a heading in docs/29", () => {
    const doc = readFileSync(resolve(process.cwd(), "../../docs/29-tune-and-troubleshoot.md"), "utf8");
    // GitHub's slug: lower case, punctuation other than - and spaces dropped, spaces to -.
    const slugs = doc.split("\n").filter((l) => l.startsWith("#")).map((l) => l.replace(/^#+\s*/, "").toLowerCase().replace(/[^a-z0-9 -]/g, "").replace(/ /g, "-"));
    for (const a of ["the-launcher-cant-be-reached", "the-runners-container-has-stopped", "the-runners-network-guard-wont-start", "the-runner-stays-offline-or-never-says-connected"]) expect(slugs).toContain(a);
  });
});

describe("setup wizard frame (BOS-2826)", () => {
  it("shows a progress bar, one main Next with the step's name, and Skip as a plain link", async () => {
    mockDocsLocal();
    render(<Setup companies={[company]} go={() => {}} onChanged={() => {}} />);
    expect(await screen.findByText(/Setting up · step 2 of 7/)).toBeTruthy();
    const bar = screen.getByLabelText("Setup progress") as HTMLProgressElement;
    expect([bar.value, bar.max]).toEqual([2, 7]);
    const next = screen.getByText(/^Next: /) as HTMLButtonElement;
    expect(next.textContent).toBe("Next: How do you want to connect your first agent?");
    expect(next.className).toContain("primary");
    expect(screen.getByText("Skip this step").className).toBe("linkish");
  });
});

describe("setup wizard: a new company's run time limit (BOS-3666)", () => {
  const withLimit: Company = { ...company, maxRunMinutes: 480 };

  it("shows the limit the new company was given, on the company step", async () => {
    stubFetchByUrl({
      "/api/setup-progress": { dismissed: false, step: 0, companyId: "c1" },
      "/api/companies/c1/setup-checklist": [],
      "/api/companies/c1/projects": [],
    });
    render(<Setup companies={[withLimit]} go={() => {}} onChanged={() => {}} />);
    const field = (await screen.findByLabelText("Longest an agent may work in one go (minutes)")) as HTMLInputElement;
    expect(field.value).toBe("480");
  });

  it("lets the owner clear it, and the clear goes to the server as no limit", async () => {
    const patches: unknown[] = [];
    stubFetchByUrl({
      "/api/setup-progress": (_url: string, init?: RequestInit) => {
        if (init?.method === "PUT") return {};
        return { dismissed: false, step: 0, companyId: "c1" };
      },
      "/api/companies/c1": (_url: string, init?: RequestInit) => {
        if (init?.method === "PATCH") patches.push(JSON.parse(String(init.body)));
        return withLimit;
      },
      "/api/companies/c1/setup-checklist": [],
      "/api/companies/c1/projects": [],
    });
    render(<Setup companies={[withLimit]} go={() => {}} onChanged={() => {}} />);
    const field = (await screen.findByLabelText("Longest an agent may work in one go (minutes)")) as HTMLInputElement;
    fireEvent.change(field, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Save run time limit" }));
    await waitFor(() => expect(patches).toContainEqual({ maxRunMinutes: null }), { timeout: 5000 });
  });
});

describe("setup wizard refresh", () => {
  it("BOS-3586 review: the Setup CEO picker lists only accounts this company can use", async () => {
    const own = { id: "own", name: "Our Claude", kind: "subscription", provider: "anthropic" };
    stubFetchByUrl({
      "/api/setup-progress": { dismissed: false, step: 6, companyId: "c1" },
      "/api/companies/c1/funding-sources": [own],
      "/api/funding-sources": [own, { id: "other", name: "Other Co Claude", kind: "subscription", provider: "anthropic" }],
      "/api/companies/c1/setup-checklist": [],
      "/api/companies/c1/projects": [project],
    });
    const withCeo: Company = { ...company, agents: [{ id: "a1", name: "CEO", role: "ceo", fundingSourceId: null } as Company["agents"][number]] };
    render(<Setup companies={[withCeo]} go={() => {}} onChanged={() => {}} />);
    const select = (await screen.findByLabelText("The CEO runs on")) as HTMLSelectElement;
    await waitFor(() => expect([...select.options].map((o) => o.textContent)).toEqual(["Choose an account", "Our Claude"]));
    expect(screen.getByText("Choose the account your CEO should run on.")).toBeTruthy();
    expect([...select.options].some((o) => o.textContent?.includes("Other Co"))).toBe(false);
  });

  it("shows Next right after the CEO's funding is saved, without waiting for a poll", async () => {
    let saved = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === "PATCH") saved = true;
        const body =
          url === "/api/setup-progress" ? { dismissed: false, step: 6, companyId: "c1" }
          : url.endsWith("/setup-checklist") ? [{ id: "funding", label: "Funding", done: saved }]
          : url === "/api/funding-sources" || url === "/api/companies/c1/funding-sources" ? [{ id: "f1", name: "Max", kind: "subscription", provider: "anthropic" }]
          : url.endsWith("/projects") ? [project]
          : {};
        return new Response(JSON.stringify(body), { status: 200 });
      }),
    );
    const withCeo: Company = { ...company, agents: [{ id: "a1", name: "CEO", role: "ceo", fundingSourceId: null } as Company["agents"][number]] };
    render(<Setup companies={[withCeo]} go={() => {}} onChanged={() => {}} />);
    expect(await screen.findByText("Skip this step")).toBeTruthy();
    await screen.findByRole("option", { name: "Max" });
    fireEvent.change(await screen.findByLabelText("The CEO runs on"), { target: { value: "f1" } });
    expect(await screen.findByText(/^Next: /)).toBeTruthy();
  });
});

describe("the What pays for the CEO picker sets a fitting program and model (BOS-4794)", () => {
  const sources = [
    { id: "s-openai", name: "OpenAI key", kind: "api_payg", provider: "openai" },
    { id: "s-ollama", name: "Ollama key", kind: "api_payg", provider: "ollama" },
    { id: "s-synthetic", name: "Synthetic key", kind: "api_payg", provider: "synthetic" },
    { id: "s-openrouter", name: "OpenRouter key", kind: "api_payg", provider: "openrouter" },
    { id: "s-google", name: "Google AI", kind: "subscription", provider: "google" },
    { id: "s-anthropic", name: "Claude Max", kind: "subscription", provider: "anthropic" },
    { id: "s-anthropic-key", name: "Anthropic API key", kind: "api_payg", provider: "anthropic" },
  ];
  const ceoWith = (over: Record<string, unknown>) =>
    ({
      id: "a1",
      companyId: "c1",
      name: "CEO",
      role: "ceo",
      agentKind: "claude",
      model: "claude-opus-4-5",
      fundingSourceId: null,
      paused: false,
      starred: false,
      duty: null,
      ...over,
    }) as Company["agents"][number];
  function renderPicker(ceo: Company["agents"][number], writes: Array<Record<string, unknown>>) {
    stubFetchByUrl({
      "/api/setup-progress": { dismissed: false, step: 6, companyId: "c1" },
      "/api/companies/c1/funding-sources": sources,
      "/api/funding-sources": sources,
      "/api/companies/c1/setup-checklist": [],
      "/api/companies/c1/projects": [project],
      "/api/agents/a1": (_url: string, init?: RequestInit) => {
        if (init?.method === "PATCH") writes.push(JSON.parse(String(init.body)));
        return { ok: true };
      },
    });
    render(<Setup companies={[{ ...company, agents: [ceo] }]} go={() => {}} onChanged={() => {}} />);
  }
  it("switches from a Claude CEO to each non-Claude provider with a valid set, and back to Claude from Codex", async () => {
    const expected: Record<string, { agentKind: string; model: string | null }> = {
      "s-openai": { agentKind: "codex", model: null },
      "s-ollama": { agentKind: "opencode", model: "ollama-cloud/kimi-k3.1-pro" },
      "s-synthetic": { agentKind: "opencode", model: "synthetic/hf:deepseek-ai/DeepSeek-V4.1-Flash-1017" },
      "s-openrouter": { agentKind: "opencode", model: "openrouter/anthropic/claude-sonnet-4" },
      "s-google": { agentKind: "antigravity", model: null },
    };
    for (const [sourceId, want] of Object.entries(expected)) {
      const writes: Array<Record<string, unknown>> = [];
      renderPicker(ceoWith({}), writes);
      const select = (await screen.findByLabelText("The CEO runs on")) as HTMLSelectElement;
      await waitFor(() => expect(select.options.length).toBe(sources.length + 1));
      fireEvent.change(select, { target: { value: sourceId } });
      const picked = sources.find((s) => s.id === sourceId)!;
      if (picked.kind !== "subscription") {
        // BOS-4861: an unset CEO picking a pay-as-you-go account confirms first, then saves with confirmFunding.
        expect(writes).toHaveLength(0);
        fireEvent.click(await screen.findByRole("button", { name: `Confirm and use ${picked.name}` }));
        await waitFor(() => expect(writes).toHaveLength(1));
        expect(writes[0]).toEqual({ fundingSourceId: sourceId, ...want, confirmFunding: true });
      } else {
        await waitFor(() => expect(writes).toHaveLength(1));
        expect(writes[0]).toEqual({ fundingSourceId: sourceId, ...want });
      }
      cleanup();
    }
    // Back to Claude from a Codex CEO on an OpenAI account: the program changes to Claude Code and the old model is cleared.
    const writes: Array<Record<string, unknown>> = [];
    renderPicker(ceoWith({ agentKind: "codex", model: "gpt-5", fundingSourceId: "s-openai" }), writes);
    const select = (await screen.findByLabelText("The CEO runs on")) as HTMLSelectElement;
    await waitFor(() => expect(select.options.length).toBe(sources.length + 1));
    fireEvent.change(select, { target: { value: "s-anthropic" } });
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]).toEqual({ fundingSourceId: "s-anthropic", agentKind: "claude", model: null });
    cleanup();
  });
  it("moves an OpenCode CEO off a Claude plan to Claude Code, keeps it on an Anthropic key, and repairs a stored OpenRouter mismatch", async () => {
    // A Claude plan's setup-token is read only by Claude Code, so an OpenCode CEO on it has no login to use.
    const planWrites: Array<Record<string, unknown>> = [];
    renderPicker(ceoWith({ agentKind: "opencode", model: "openrouter/anthropic/claude-sonnet-4", fundingSourceId: "s-openrouter" }), planWrites);
    const planSelect = (await screen.findByLabelText("The CEO runs on")) as HTMLSelectElement;
    await waitFor(() => expect(planSelect.options.length).toBe(sources.length + 1));
    fireEvent.change(planSelect, { target: { value: "s-anthropic" } });
    await waitFor(() => expect(planWrites).toHaveLength(1));
    expect(planWrites[0]).toEqual({ fundingSourceId: "s-anthropic", agentKind: "claude", model: null });
    cleanup();
    // An Anthropic API key is read by OpenCode too, so the same program and model stay.
    const keyWrites: Array<Record<string, unknown>> = [];
    renderPicker(ceoWith({ agentKind: "opencode", model: "claude-opus-4-5", fundingSourceId: "s-ollama" }), keyWrites);
    const keySelect = (await screen.findByLabelText("The CEO runs on")) as HTMLSelectElement;
    await waitFor(() => expect(keySelect.options.length).toBe(sources.length + 1));
    fireEvent.change(keySelect, { target: { value: "s-anthropic-key" } });
    await waitFor(() => expect(keyWrites).toHaveLength(1));
    expect(keyWrites[0]).toEqual({ fundingSourceId: "s-anthropic-key", agentKind: "opencode", model: "claude-opus-4-5" });
    cleanup();
    // Re-picking the same OpenRouter account while the CEO is on Claude Code repairs the pair instead of keeping it.
    const repairWrites: Array<Record<string, unknown>> = [];
    renderPicker(ceoWith({ agentKind: "claude", model: "claude-opus-4-5", fundingSourceId: "s-openrouter" }), repairWrites);
    const repairSelect = (await screen.findByLabelText("The CEO runs on")) as HTMLSelectElement;
    await waitFor(() => expect(repairSelect.options.length).toBe(sources.length + 1));
    fireEvent.change(repairSelect, { target: { value: "s-openrouter" } });
    await waitFor(() => expect(repairWrites).toHaveLength(1));
    expect(repairWrites[0]).toEqual({ fundingSourceId: "s-openrouter", agentKind: "opencode", model: "openrouter/anthropic/claude-sonnet-4" });
    cleanup();
  });
});

describe("the What pays for the CEO picker confirms a move to pay as you go and reads the account's real login (BOS-4861)", () => {
  const plan = { id: "plan", name: "Claude Max", kind: "subscription", provider: "anthropic", loginEnvs: ["CLAUDE_CODE_OAUTH_TOKEN"] };
  const payg = { id: "payg", name: "Anthropic API key", kind: "api_payg", provider: "anthropic", loginEnvs: ["ANTHROPIC_API_KEY"] };
  const gateway = { id: "gw", name: "OpenRouter gateway", kind: "api_payg", provider: "openrouter", loginEnvs: ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN"] };
  const routerKey = { id: "rk", name: "OpenRouter key", kind: "api_payg", provider: "openrouter", loginEnvs: ["OPENROUTER_API_KEY"] };
  const ceoWith = (over: Record<string, unknown>) =>
    ({
      id: "a1",
      companyId: "c1",
      name: "CEO",
      role: "ceo",
      agentKind: "claude",
      model: "claude-opus-4-5",
      fundingSourceId: null,
      paused: false,
      starred: false,
      duty: null,
      ...over,
    }) as Company["agents"][number];
  function renderPicker(sources: Array<Record<string, unknown>>, ceo: Company["agents"][number], writes: Array<Record<string, unknown>>, patch?: (body: Record<string, unknown>, n: number) => unknown) {
    stubFetchByUrl({
      "/api/setup-progress": { dismissed: false, step: 6, companyId: "c1" },
      "/api/companies/c1/funding-sources": sources,
      "/api/funding-sources": sources,
      "/api/companies/c1/setup-checklist": [],
      "/api/companies/c1/projects": [project],
      "/api/agents/a1": (_url: string, init?: RequestInit) => {
        if (init?.method === "PATCH") {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          writes.push(body);
              if (patch) return patch(body, writes.length);
            }
            return { ok: true };
          },
        });
    return render(<Setup companies={[{ ...company, agents: [ceo] }]} go={() => {}} onChanged={() => {}} />);
  }

  it("asks again before pay as you go after the owner picks Not set (plan, then Not set, then a pay-as-you-go account)", async () => {
    const writes: Array<Record<string, unknown>> = [];
    const view = renderPicker([plan, payg], ceoWith({ fundingSourceId: "plan" }), writes);
    const select = (await screen.findByLabelText("The CEO runs on")) as HTMLSelectElement;
    await waitFor(() => expect(select.options.length).toBe(3));
    // Picking "Not set" clears the CEO's account at once, so the picker no longer sees the plan.
    fireEvent.change(select, { target: { value: "" } });
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]).toEqual({ fundingSourceId: null });
    view.rerender(<Setup companies={[{ ...company, agents: [ceoWith({ fundingSourceId: null })] }]} go={() => {}} onChanged={() => {}} />);
    // Picking a pay-as-you-go account must still ask, with no plan name to show and no write.
    fireEvent.change(select, { target: { value: "payg" } });
    const confirm = await screen.findByTestId("setup-ceo-funding-confirm");
    expect(confirm.textContent).toContain("is pay as you go, not a fixed monthly plan: the more your CEO works, the more you pay.");
    expect(confirm.textContent).toContain("Nothing changes unless you confirm.");
    expect(confirm.textContent).not.toContain("null");
    expect(screen.getByRole("group", { name: "Confirm a pay-as-you-go account" })).toBeTruthy();
    expect(writes).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Don't use Anthropic API key" }));
    expect(writes).toHaveLength(1);
    expect(select.value).toBe("");
  });

  it("asks in plain words before moving from a plan to pay as you go; Leave keeps the plan and Confirm saves with confirmFunding", async () => {
    const writes: Array<Record<string, unknown>> = [];
    renderPicker([plan, payg], ceoWith({ fundingSourceId: "plan" }), writes);
    const select = (await screen.findByLabelText("The CEO runs on")) as HTMLSelectElement;
    await waitFor(() => expect(select.options.length).toBe(3));
    fireEvent.change(select, { target: { value: "payg" } });
    expect(writes).toHaveLength(0);
    const confirm = await screen.findByTestId("setup-ceo-funding-confirm");
    expect(confirm.textContent).toContain("is pay as you go, not a fixed monthly plan: the more your CEO works, the more you pay.");
    expect(confirm.textContent).toContain("Your CEO stays on Claude Max unless you confirm.");
    expect(screen.getByRole("group", { name: "Confirm a pay-as-you-go account" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Leave the CEO on Claude Max" }));
    expect(writes).toHaveLength(0);
    expect(screen.queryByTestId("setup-ceo-funding-confirm")).toBeNull();
    expect(select.value).toBe("plan");
    // Picking it again and confirming saves the move, with the server's confirmation flag.
    fireEvent.change(select, { target: { value: "payg" } });
    fireEvent.click(await screen.findByRole("button", { name: "Confirm and use Anthropic API key" }));
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]).toEqual({ fundingSourceId: "payg", agentKind: "claude", model: "claude-opus-4-5", confirmFunding: true });
    expect(screen.queryByTestId("setup-ceo-funding-confirm")).toBeNull();
  });

  it("shows the same confirmation when the server answers 409 confirm_payg, and only then sends confirmFunding", async () => {
    // The client's list is behind: it thinks the CEO is already on a pay-as-you-go account, so it sends without
    // asking, and the server (which knows the plan) answers 409 with the plain-words confirmation instead.
    const stalePayg = { id: "stale-plan", name: "Claude Max", kind: "api_payg", provider: "anthropic", loginEnvs: ["ANTHROPIC_API_KEY"] };
    const writes: Array<Record<string, unknown>> = [];
    renderPicker([stalePayg, payg], ceoWith({ fundingSourceId: "stale-plan" }), writes, (body, n) =>
      n === 1
        ? new Response(JSON.stringify({ error: "confirm_payg", message: "This moves the agent from the plan Claude Max to Anthropic API key, which is paid for per use. Save again to confirm.", from: "Claude Max", to: "Anthropic API key" }), { status: 409, headers: { "content-type": "application/json" } })
        : { ok: true },
    );
    const select = (await screen.findByLabelText("The CEO runs on")) as HTMLSelectElement;
    await waitFor(() => expect(select.options.length).toBe(3));
    fireEvent.change(select, { target: { value: "payg" } });
    const confirm = await screen.findByTestId("setup-ceo-funding-confirm");
    expect(writes).toHaveLength(1);
    expect(writes[0]).not.toHaveProperty("confirmFunding");
    expect(confirm.textContent).toContain("is pay as you go");
    expect(confirm.textContent).toContain("Leave the CEO on");
    fireEvent.click(screen.getByRole("button", { name: /^Confirm and use/ }));
    await waitFor(() => expect(writes).toHaveLength(2));
    expect(writes[1]).toMatchObject({ fundingSourceId: "payg", confirmFunding: true });
  });

  it("keeps a Claude Code CEO on Claude Code for an OpenRouter account with a gateway login, and still moves it to OpenCode for an API key", async () => {
    const gatewayWrites: Array<Record<string, unknown>> = [];
    renderPicker([gateway, routerKey], ceoWith({ fundingSourceId: null }), gatewayWrites);
    const gatewaySelect = (await screen.findByLabelText("The CEO runs on")) as HTMLSelectElement;
    await waitFor(() => expect(gatewaySelect.options.length).toBe(3));
    fireEvent.change(gatewaySelect, { target: { value: "gw" } });
    expect(gatewayWrites).toHaveLength(0);
    fireEvent.click(await screen.findByRole("button", { name: "Confirm and use OpenRouter gateway" }));
    await waitFor(() => expect(gatewayWrites).toHaveLength(1));
    expect(gatewayWrites[0]).toEqual({ fundingSourceId: "gw", agentKind: "claude", model: "claude-opus-4-5", confirmFunding: true });
    cleanup();
    const keyWrites: Array<Record<string, unknown>> = [];
    renderPicker([gateway, routerKey], ceoWith({ fundingSourceId: null }), keyWrites);
    const keySelect = (await screen.findByLabelText("The CEO runs on")) as HTMLSelectElement;
    await waitFor(() => expect(keySelect.options.length).toBe(3));
    fireEvent.change(keySelect, { target: { value: "rk" } });
    expect(keyWrites).toHaveLength(0);
    fireEvent.click(await screen.findByRole("button", { name: "Confirm and use OpenRouter key" }));
    await waitFor(() => expect(keyWrites).toHaveLength(1));
    expect(keyWrites[0]).toEqual({ fundingSourceId: "rk", agentKind: "opencode", model: "openrouter/anthropic/claude-sonnet-4", confirmFunding: true });
  });
});

describe("the Finish setting up card and the first merge", () => {
  const ids = ["company", "project", "runner", "credential", "git", "checks", "funding", "ticket"];
  const show = (merged: boolean) => {
    const items = [...ids.map((id) => ({ id, label: id, done: true })), { id: "merged", label: merged ? "First ticket merged: BOS-12, 2 h 40 min after setup started" : "First ticket merged", done: merged }];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => new Response(JSON.stringify(url === "/api/setup-progress" ? { dismissed: false, step: 0, companyId: "c1", firstMerge: null } : items), { status: 200 })));
    render(<SetupChecklist companyId="c1" go={() => {}} />);
  };

  it("stays while only the merge is left", async () => {
    show(false);
    expect(await screen.findByText(/First ticket merged/)).toBeTruthy();
    expect(screen.getByText("Finish setting up")).toBeTruthy();
  });

  it("stays once the merge is done, showing how long it took", async () => {
    show(true);
    expect(await screen.findByText(/First ticket merged: BOS-12, 2 h 40 min after setup started/)).toBeTruthy();
    expect(screen.getByText("Setup finished")).toBeTruthy();
    expect(screen.getByText("Dismiss")).toBeTruthy();
  });
});

describe("the connect step: one equal list of every way to pay (BOS-2815)", () => {
  const withCeo: Company = { ...company, agents: [{ id: "a1", name: "CEO", role: "ceo", fundingSourceId: null } as Company["agents"][number]] };
  // The owner's list (the card's answer): plans and keys by provider, nothing favoured; the rows come from funding.ts.
  const TEST_SITE_STEPS = [
    { name: "Claude Pro or Max plan", meta: "Fixed monthly · You run one command on your computer" },
    { name: "Anthropic API key", meta: "Pay as you go · You only need a browser" },
    // BOS-4886 / BOS-4796: both the ChatGPT plan and the Ollama Cloud plan are switched on.
    { name: "ChatGPT plan", meta: "Fixed monthly · You only need a browser" },
    { name: "OpenAI API key", meta: "Pay as you go · You only need a browser" },
    { name: "Ollama Cloud plan", meta: "Fixed monthly · You only need a browser" },
    { name: "Ollama Cloud API key", meta: "Pay as you go · You only need a browser" },
    { name: "Synthetic", meta: "Pay as you go, or a fixed monthly plan · You only need a browser" },
    { name: "OpenRouter", meta: "Pay as you go · You only need a browser" },
    // BOS-3379: the sign-in runs in the browser (Google's page, then the code pasted on the Funding card).
    { name: "Google AI plan", meta: "Fixed monthly · You only need a browser" },
    { name: "Other API provider", meta: "Pay as you go · You only need a browser" },
  ];

  const stub = (opts: { grants?: unknown; sources?: unknown; secrets?: unknown; writes?: Array<{ url: string; method: string; body: unknown }> } = {}) =>
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        opts.writes?.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : null });
        const body =
          url === "/api/setup-progress" ? { dismissed: false, step: 3, companyId: "c1" }
          : url.endsWith("/grants") ? (opts.grants ?? [])
          : url === "/api/funding-sources" && method === "GET" ? (opts.sources ?? [])
          : url === "/api/secrets" && method === "GET" ? (opts.secrets ?? [])
          : url === "/api/secrets" && method === "POST" ? { secret: { id: "s9" }, warnings: [] }
          : url === "/api/funding-sources" && method === "POST" ? { id: "f9" }
          : url.endsWith("/setup-checklist") ? [] : [];
        return new Response(JSON.stringify(body), { status: 200 });
      }),
    );

  it("shows the step as a plain list of every option, each with its cost and what you need, and none picked or favoured", async () => {
    stub();
    render(<Setup companies={[withCeo]} go={() => {}} onChanged={() => {}} />);
    const list = await screen.findByRole("list", { name: "Ways to connect an agent" });
    const rows = Array.from(list.querySelectorAll<HTMLElement>("[data-testid^='setup-connect-row-']"));
    const picked = rows.map((r) => {
      const button = r.querySelector("button")!;
      const name = button.querySelector(".connect-name")!.textContent;
      const meta = button.querySelector(".connect-meta")!.textContent!;
      return { name, meta, expanded: button.getAttribute("aria-expanded"), classes: r.className };
    });
    expect(picked.map(({ classes: _, ...rest }) => rest)).toEqual(TEST_SITE_STEPS.map((s) => ({ ...s, expanded: "false" })));
    // Equal rows: one class, so no row is styled apart, and no text marks one as recommended or the default.
    expect(new Set(picked.map((p) => p.classes))).toEqual(new Set(["connect-row"]));
    expect(list.textContent).not.toMatch(/recommended|best|default|suggested/i);
    // No detail is open until the owner picks one.
    expect(screen.queryByText("Save and connect")).toBeNull();
  });

  it("a plan that needs a command says to install the tool first, with a link, before the command and the paste", async () => {
    stub();
    render(<Setup companies={[withCeo]} go={() => {}} onChanged={() => {}} />);
    fireEvent.click(await screen.findByText("Claude Pro or Max plan"));
    const detail = screen.getByText("Save and connect").closest(".connect-detail")!;
    const steps = detail.querySelector("ol")!;
    const items = Array.from(steps.querySelectorAll("li")).map((li) => li.textContent!);
    expect(items).toHaveLength(5);
    expect(steps.querySelector("li.muted")).toBeNull();
    expect(items[0]).toContain("any computer with a web browser");
    expect(items[0]).toContain("doesn't have to be the one running Boss Man");
    expect(items[1]).toContain("Install Claude Code");
    expect(steps.querySelector("li a")!.getAttribute("href")).toBe("https://code.claude.com/docs/en/setup");
    expect(items.some((t) => t.includes("claude setup-token"))).toBe(true);
    // BOS-5068: a code shown in the browser goes back into the waiting terminal, not into Boss Man.
    expect(items.some((t) => t.includes("paste it into the terminal window that is waiting, not into Boss Man"))).toBe(true);
    expect(items.some((t) => t.includes("That code is not the setup token"))).toBe(true);
    expect(items.some((t) => t.includes("sk-ant-oat01-"))).toBe(true);
    expect(items.some((t) => t.includes("shown once"))).toBe(true);
    const source = detail.querySelector("p.muted")!;
    expect(source.querySelector("a")!.getAttribute("href")).toBe("https://code.claude.com/docs/en/authentication#generate-a-long-lived-token");
    expect(source.textContent).toBe("These steps come from Claude Code's authentication page, checked 28 December 2026. We haven't run the command ourselves yet, so what your terminal shows may look slightly different.");
    expect(screen.getByText(/starts with "sk-ant-oat01"/)).toBeTruthy();
  });

  it("saves an Anthropic API key from this step alone: secret, grant, funding source, then the CEO", async () => {
    const writes: Array<{ url: string; method: string; body: unknown }> = [];
    stub({ writes });
    render(<Setup companies={[withCeo]} go={() => {}} onChanged={() => {}} />);
    fireEvent.click(await screen.findByText("Anthropic API key"));
    // BOS-5078: one action per line, the sign-in first, and Anthropic's own Spend limits page in the steps.
    const detail = screen.getByText("Save and connect").closest(".connect-detail")!;
    expect(detail.textContent).toContain("platform.claude.com");
    expect(detail.textContent).toContain("Go to Billing and buy some credit.");
    expect(detail.textContent).toContain("Go to Spend limits and set the most you want to spend in a month.");
    expect(detail.textContent).toContain("Go to API keys and press Create key.");
    expect(detail.textContent).not.toContain("If the site lets you set a spending limit");
    expect(detail.querySelector("ol")!.textContent).not.toContain("Checked against Anthropic's help pages");
    expect(detail.textContent).toContain("Checked against Anthropic's help pages on 27 November 2026, but not in a signed-in account. The page may look different.");
    fireEvent.change(screen.getByLabelText("Anthropic key"), { target: { value: "sk-ant-api03-made-up" } });
    fireEvent.click(screen.getByText("Save and connect"));
    await screen.findByText(/stored encrypted/);
    const mine = writes.filter((c) => c.method !== "GET" && c.url !== "/api/setup-progress");
    expect(mine.map((c) => `${c.method} ${c.url}`)).toEqual(["POST /api/secrets", "POST /api/secrets/s9/grants", "POST /api/funding-sources", "PATCH /api/agents/a1"]);
    expect(mine[0]!.body).toMatchObject({ kind: "anthropic_api_key" });
    expect(mine[1]!.body).toMatchObject({ envName: "ANTHROPIC_API_KEY", companyId: "c1" });
    expect(mine[2]!.body).toMatchObject({ kind: "api_payg", provider: "anthropic", secretId: "s9" });
    expect(mine[3]!.body).toEqual({ fundingSourceId: "f9", agentKind: "claude", model: null });
  });

  it("the Ollama Cloud plan row takes an API key, says included credit comes first, and saves a subscription for OpenCode (BOS-4796)", async () => {
    const writes: Array<{ url: string; method: string; body: unknown }> = [];
    stub({ writes });
    render(<Setup companies={[withCeo]} go={() => {}} onChanged={() => {}} />);
    fireEvent.click(await screen.findByText("Ollama Cloud plan"));
    const detail = screen.getByTestId("setup-connect-row-ollama-plan").querySelector(".connect-detail")!;
    expect(detail.textContent).toContain("On ollama.com, open Settings, then Keys, and press Create key.");
    expect(detail.textContent).toContain("We haven't walked through these steps in a signed-in account yet, so Ollama's page may look different. The key you need is the one it calls an API key.");
    expect(detail.textContent).toContain("Your plan's included credit is used first. After that, Ollama uses any credit you have bought, which is real money.");
    expect(detail.textContent).not.toMatch(/Install|ollama signin|runner runs on/i);
    fireEvent.change(screen.getByLabelText("Ollama key"), { target: { value: "made-up-ollama-key" } });
    fireEvent.click(screen.getByText("Save and connect"));
    expect(await screen.findByText("Saved. Your CEO will run on App Co Ollama. The key is stored encrypted and won't be shown again, so there is nothing more to do here.")).toBeTruthy();
    const mine = writes.filter((c) => c.method !== "GET" && c.url !== "/api/setup-progress");
    expect(mine.map((c) => `${c.method} ${c.url}`)).toEqual(["POST /api/secrets", "POST /api/secrets/s9/grants", "POST /api/funding-sources", "PATCH /api/agents/a1"]);
    expect(mine[0]!.body).toMatchObject({ kind: "generic" });
    expect(mine[1]!.body).toMatchObject({ envName: "OLLAMA_API_KEY", companyId: "c1" });
    expect(mine[2]!.body).toMatchObject({ kind: "subscription", provider: "ollama", secretId: "s9" });
    expect(mine[3]!.body).toEqual({ fundingSourceId: "f9", agentKind: "opencode", model: "ollama-cloud/kimi-k3.1-pro" });
  });

  it("picking the Ollama Cloud plan row when an Ollama pay-as-you-go source uses the same key turns it into a subscription (BOS-4796)", async () => {
    const writes: Array<{ url: string; method: string; body: unknown }> = [];
    const onPayg: Company = {
      ...withCeo,
      agents: [{ ...withCeo.agents[0]!, fundingSourceId: "f5", agentKind: "claude" }],
    };
    stub({
      writes,
      grants: [{ id: "g5", envName: "OLLAMA_API_KEY", secretId: "s5", secretName: "App Co Ollama Cloud API key", hint: null, deployTargetId: null, agentIds: [] }],
      sources: [{ id: "f5", name: "App Co Ollama", kind: "api_payg", provider: "ollama", secretId: "s5" }],
    });
    render(<Setup companies={[onPayg]} go={() => {}} onChanged={() => {}} />);
    fireEvent.click(await screen.findByText("Ollama Cloud plan"));
    fireEvent.change(screen.getByLabelText("Ollama key"), { target: { value: "made-up-ollama-key" } });
    fireEvent.click(screen.getByText("Save and connect"));
    await screen.findByText(/stored encrypted/);
    const mine = writes.filter((c) => c.method !== "GET" && c.url !== "/api/setup-progress");
    expect(mine.map((c) => `${c.method} ${c.url}`)).toEqual(["PUT /api/secrets/s5/value", "PATCH /api/funding-sources/f5", "PATCH /api/agents/a1"]);
    expect(mine[0]!.body).toEqual({ value: "made-up-ollama-key" });
    expect(mine[1]!.body).toEqual({ kind: "subscription" });
    expect(mine[2]!.body).toEqual({ fundingSourceId: "f5", agentKind: "opencode", model: "ollama-cloud/kimi-k3.1-pro" });
    expect(screen.getByText("Saved. Boss Man now lists this Ollama Cloud account as a monthly plan, not pay as you go, for every company that uses it. What Ollama charges you hasn't changed. Your CEO will run on App Co Ollama. The key is stored encrypted and won't be shown again, so there is nothing more to do here.")).toBeTruthy();
  });

  it("saving the Ollama Cloud plan with no CEO lists the account differently and asks for the CEO step (BOS-4796)", async () => {
    stub({
      grants: [{ id: "g5", envName: "OLLAMA_API_KEY", secretId: "s5", secretName: "App Co Ollama Cloud API key", hint: null, deployTargetId: null, agentIds: [] }],
      sources: [{ id: "f5", name: "App Co Ollama", kind: "api_payg", provider: "ollama", secretId: "s5" }],
    });
    render(<Setup companies={[company]} go={() => {}} onChanged={() => {}} />);
    fireEvent.click(await screen.findByText("Ollama Cloud plan"));
    fireEvent.change(screen.getByLabelText("Ollama key"), { target: { value: "made-up-ollama-key" } });
    fireEvent.click(screen.getByText("Save and connect"));
    expect(await screen.findByText(/Boss Man now lists this Ollama Cloud account as a monthly plan, not pay as you go, for every company that uses it\. What Ollama charges you hasn't changed\. The key is stored encrypted and won't be shown again\. This company has no CEO yet/)).toBeTruthy();
  });

  it("saving the Ollama Cloud plan while the CEO runs on another account drops the pay-as-you-go clause and adds the kind note (BOS-4796)", async () => {
    const onOther: Company = { ...withCeo, agents: [{ ...withCeo.agents[0]!, fundingSourceId: "f0", agentKind: "claude" }] };
    stub({
      grants: [{ id: "g5", envName: "OLLAMA_API_KEY", secretId: "s5", secretName: "App Co Ollama Cloud API key", hint: null, deployTargetId: null, agentIds: [] }],
      sources: [
        { id: "f0", name: "App Co Anthropic", kind: "api_payg", provider: "anthropic", secretId: "s0" },
        { id: "f5", name: "App Co Ollama", kind: "api_payg", provider: "ollama", secretId: "s5" },
      ],
    });
    render(<Setup companies={[onOther]} go={() => {}} onChanged={() => {}} />);
    fireEvent.click(await screen.findByText("Ollama Cloud plan"));
    fireEvent.change(screen.getByLabelText("Ollama key"), { target: { value: "made-up-ollama-key" } });
    fireEvent.click(screen.getByText("Save and connect"));
    const msg = await screen.findByText(/App Co Ollama is saved, but your CEO still runs on App Co Anthropic/);
    expect(msg.textContent).toBe('App Co Ollama is saved, but your CEO still runs on App Co Anthropic. To use App Co Ollama instead, choose it on the "What pays for the CEO" step. Boss Man now lists this Ollama Cloud account as a monthly plan, not pay as you go, for every company that uses it. What Ollama charges you hasn\'t changed. The key is stored encrypted and won\'t be shown again.');
    expect(msg.textContent).not.toContain("is pay as you go, so you are charged");
  });

  it("a retry after the Ollama source change fails patches the source again before moving the CEO (BOS-4796)", async () => {
    const writes: Array<{ url: string; method: string; body: unknown }> = [];
    const record = (url: string, init?: RequestInit) => {
      writes.push({ url, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null });
    };
    let failSourcePatch = true;
    stubFetchByUrl({
      "/api/setup-progress": { dismissed: false, step: 3, companyId: "c1" },
      "/api/companies/c1/grants": [{ id: "g5", envName: "OLLAMA_API_KEY", secretId: "s5", secretName: "App Co Ollama Cloud API key", hint: null, deployTargetId: null, agentIds: [] }],
      "/api/funding-sources": [{ id: "f5", name: "App Co Ollama", kind: "api_payg", provider: "ollama", secretId: "s5" }],
      "/api/companies/c1/setup-checklist": [],
      "/api/companies/c1/projects": [],
      "/api/secrets": [],
      "/api/secrets/s5/value": (url: string, init?: RequestInit) => {
        record(url, init);
        return {};
      },
      "/api/funding-sources/f5": (url: string, init?: RequestInit) => {
        record(url, init);
        if (failSourcePatch) {
          failSourcePatch = false;
          return new Response(JSON.stringify({ error: "The server is busy. Try again." }), { status: 500 });
        }
        return {};
      },
      "/api/agents/a1": (url: string, init?: RequestInit) => {
        record(url, init);
        return {};
      },
    });
    render(<Setup companies={[withCeo]} go={() => {}} onChanged={() => {}} />);
    fireEvent.click(await screen.findByText("Ollama Cloud plan"));
    fireEvent.change(screen.getByLabelText("Ollama key"), { target: { value: "made-up-ollama-key" } });
    fireEvent.click(screen.getByText("Save and connect"));
    await screen.findByRole("alert");
    expect(writes.some((c) => c.method === "PATCH" && c.url === "/api/agents/a1")).toBe(false);
    fireEvent.click(screen.getByText("Save and connect"));
    await screen.findByText(/stored encrypted/);
    const mine = writes.filter((c) => c.method !== "GET" && c.url !== "/api/setup-progress");
    expect(mine.map((c) => `${c.method} ${c.url}`)).toEqual(["PUT /api/secrets/s5/value", "PATCH /api/funding-sources/f5", "PATCH /api/funding-sources/f5", "PATCH /api/agents/a1"]);
    expect(screen.getByText(/Boss Man now lists this Ollama Cloud account as a monthly plan, not pay as you go, for every company that uses it\. What Ollama charges you hasn't changed\./)).toBeTruthy();
  });

  it("re-saving a Synthetic key leaves a Synthetic monthly plan as a subscription and never patches its source (BOS-4796)", async () => {
    const writes: Array<{ url: string; method: string; body: unknown }> = [];
    stub({
      writes,
      grants: [{ id: "g8", envName: "SYNTHETIC_API_KEY", secretId: "s8", secretName: "App Co Synthetic", hint: null, deployTargetId: null, agentIds: [] }],
      sources: [{ id: "f8", name: "App Co Synthetic", kind: "subscription", provider: "synthetic", secretId: "s8" }],
    });
    render(<Setup companies={[withCeo]} go={() => {}} onChanged={() => {}} />);
    fireEvent.click(await screen.findByText("Synthetic"));
    fireEvent.change(screen.getByLabelText("Synthetic key"), { target: { value: "made-up-synthetic-key" } });
    fireEvent.click(screen.getByText("Save and connect"));
    await screen.findByText(/stored encrypted/);
    const mine = writes.filter((c) => c.method !== "GET" && c.url !== "/api/setup-progress");
    expect(mine.map((c) => `${c.method} ${c.url}`)).toEqual(["PUT /api/secrets/s8/value", "PATCH /api/agents/a1"]);
    expect(mine.some((c) => c.url.startsWith("/api/funding-sources/"))).toBe(false);
  });

  it("a same-key source for another provider is left alone and a new Ollama source is made instead (BOS-4796)", async () => {
    const writes: Array<{ url: string; method: string; body: unknown }> = [];
    stub({
      writes,
      grants: [{ id: "g5", envName: "OLLAMA_API_KEY", secretId: "s5", secretName: "App Co Ollama Cloud API key", hint: null, deployTargetId: null, agentIds: [] }],
      sources: [{ id: "f5", name: "App Co Other", kind: "subscription", provider: "anthropic", secretId: "s5" }],
    });
    render(<Setup companies={[withCeo]} go={() => {}} onChanged={() => {}} />);
    fireEvent.click(await screen.findByText("Ollama Cloud plan"));
    fireEvent.change(screen.getByLabelText("Ollama key"), { target: { value: "made-up-ollama-key" } });
    fireEvent.click(screen.getByText("Save and connect"));
    await screen.findByText(/stored encrypted/);
    const mine = writes.filter((c) => c.method !== "GET" && c.url !== "/api/setup-progress");
    expect(mine.map((c) => `${c.method} ${c.url}`)).toEqual(["PUT /api/secrets/s5/value", "POST /api/funding-sources", "PATCH /api/agents/a1"]);
    expect(mine[1]!.body).toMatchObject({ kind: "subscription", provider: "ollama", secretId: "s5" });
  });

  it("picking the Ollama Cloud API key row when a subscription source uses the same key turns it into pay as you go and says so (BOS-4796)", async () => {
    const writes: Array<{ url: string; method: string; body: unknown }> = [];
    stub({
      writes,
      grants: [{ id: "g5", envName: "OLLAMA_API_KEY", secretId: "s5", secretName: "App Co Ollama Cloud API key", hint: null, deployTargetId: null, agentIds: [] }],
      sources: [{ id: "f5", name: "App Co Ollama", kind: "subscription", provider: "ollama", secretId: "s5" }],
    });
    render(<Setup companies={[withCeo]} go={() => {}} onChanged={() => {}} />);
    fireEvent.click(await screen.findByText("Ollama Cloud API key"));
    fireEvent.change(screen.getByLabelText("Ollama key"), { target: { value: "made-up-ollama-key" } });
    fireEvent.click(screen.getByText("Save and connect"));
    await screen.findByText(/stored encrypted/);
    const mine = writes.filter((c) => c.method !== "GET" && c.url !== "/api/setup-progress");
    expect(mine.map((c) => `${c.method} ${c.url}`)).toEqual(["PUT /api/secrets/s5/value", "PATCH /api/funding-sources/f5", "PATCH /api/agents/a1"]);
    expect(mine[1]!.body).toEqual({ kind: "api_payg" });
    expect(screen.getByText(/Boss Man now lists this Ollama Cloud account as pay as you go, not a monthly plan, for every company that uses it\. What Ollama charges you hasn't changed\./)).toBeTruthy();
  });

  it("an Ollama key saved for a pay-as-you-go source shows the Saved line until the CEO is pointed at it (BOS-4796)", async () => {
    stub({
      grants: [{ id: "g5", envName: "OLLAMA_API_KEY", secretId: "s5", secretName: "App Co Ollama Cloud API key", hint: null, deployTargetId: null, agentIds: [] }],
      sources: [{ id: "f5", name: "App Co Ollama", kind: "api_payg", provider: "ollama", secretId: "s5" }],
    });
    render(<Setup companies={[withCeo]} go={() => {}} onChanged={() => {}} />);
    const line = (await screen.findByText(/An account is saved, but it isn't chosen for your CEO yet/)).closest("p")!;
    expect(line.textContent).toContain("Saved");
    expect(line.textContent).not.toContain("Connected");
    expect(line.textContent).not.toContain("Your agents can run on");
  });

  it("an Ollama key saved for a plan source shows Connected with the CEO's account when the CEO runs on it (BOS-4796)", async () => {
    const funded: Company = { ...withCeo, agents: [{ ...withCeo.agents[0]!, fundingSourceId: "f5", agentKind: "opencode" }] };
    stub({
      grants: [{ id: "g5", envName: "OLLAMA_API_KEY", secretId: "s5", secretName: "App Co Ollama Cloud API key", hint: null, deployTargetId: null, agentIds: [] }],
      sources: [{ id: "f5", name: "App Co Ollama", kind: "subscription", provider: "ollama", secretId: "s5" }],
      secrets: [{ id: "s5" }],
    });
    render(<Setup companies={[funded]} go={() => {}} onChanged={() => {}} />);
    const line = (await screen.findByText(/Your CEO runs on App Co Ollama/)).closest("p")!;
    expect(line.textContent).toBe('Connected Your CEO runs on App Co Ollama. To change this, choose another account on the "What pays for the CEO" step.');
    expect(line.textContent).not.toContain("Your agents can run on");
  });

  it("OpenAI and OpenRouter key steps say to add credit, with the checked note outside the numbered steps (BOS-5078)", async () => {
    stub();
    render(<Setup companies={[withCeo]} go={() => {}} onChanged={() => {}} />);
    fireEvent.click(await screen.findByText("OpenAI API key"));
    const openAi = screen.getByTestId("setup-connect-row-openai-key").querySelector(".connect-detail")!;
    expect(Array.from(openAi.querySelectorAll("ol li")).map((li) => li.textContent)).toEqual([
      "Open platform.openai.com and sign in.",
      "Go to Billing and add some credit.",
      "Go to API keys and press Create new secret key.",
      "If the site lets you set a spending limit, set one now. Agents can use this key without asking you each time.",
      "Copy the whole key; the site shows it once. Paste it below.",
    ]);
    expect(openAi.querySelector("ol")!.textContent).not.toContain("We haven't walked through these steps");
    expect(openAi.textContent).toContain("We haven't walked through these steps in a signed-in account yet, so OpenAI's page may look different. The key you need is the one it calls an API key.");
    cleanup();
    stub();
    render(<Setup companies={[withCeo]} go={() => {}} onChanged={() => {}} />);
    fireEvent.click(await screen.findByText("OpenRouter"));
    const openRouter = screen.getByTestId("setup-connect-row-openrouter").querySelector(".connect-detail")!;
    const items = Array.from(openRouter.querySelectorAll("ol li")).map((li) => li.textContent);
    expect(items[1]).toBe("Go to Credits and add some credit.");
    expect(items[2]).toBe("Go to Keys and press Create key.");
    cleanup();
    stub();
    render(<Setup companies={[withCeo]} go={() => {}} onChanged={() => {}} />);
    fireEvent.click(await screen.findByText("Ollama Cloud API key"));
    const ollama = screen.getByTestId("setup-connect-row-ollama-key").querySelector(".connect-detail")!;
    const ollamaItems = Array.from(ollama.querySelectorAll("ol li")).map((li) => li.textContent);
    expect(ollamaItems[1]).toBe("On ollama.com, open Settings, then Keys, and press Create key.");
  });

  it("shows a saved account as Saved (not Connected) when it isn't chosen for the CEO, and names the step to choose it (BOS-5078)", async () => {
    stub({
      grants: [{ id: "g9", envName: "ANTHROPIC_API_KEY", secretId: "s5", secretName: "App Co Anthropic API key", hint: null, deployTargetId: null, agentIds: [] }],
      sources: [{ id: "f5", name: "App Co Anthropic", kind: "api_payg", provider: "anthropic", secretId: "s5" }],
      secrets: [{ id: "s5" }],
    });
    render(<Setup companies={[withCeo]} go={() => {}} onChanged={() => {}} />);
    const line = (await screen.findByText(/An account is saved, but it isn't chosen for your CEO yet/)).closest("p")!;
    expect(line.textContent).toContain("Saved");
    expect(line.textContent).not.toContain("Connected");
    expect(line.textContent).toContain('An account is saved, but it isn\'t chosen for your CEO yet. Choose it on the "What pays for the CEO" step.');
  });

  it("when the CEO runs on a saved account, says to change it on the What pays for the CEO step (BOS-5078)", async () => {
    const funded: Company = { ...company, agents: [{ id: "a1", name: "CEO", role: "ceo", fundingSourceId: "f5" } as Company["agents"][number]] };
    stub({
      grants: [{ id: "g9", envName: "ANTHROPIC_API_KEY", secretId: "s5", secretName: "App Co Anthropic API key", hint: null, deployTargetId: null, agentIds: [] }],
      sources: [{ id: "f5", name: "App Co Anthropic", kind: "api_payg", provider: "anthropic", secretId: "s5" }],
      secrets: [{ id: "s5" }],
    });
    render(<Setup companies={[funded]} go={() => {}} onChanged={() => {}} />);
    const line = (await screen.findByText(/Your CEO runs on App Co Anthropic/)).closest("p")!;
    expect(line.textContent).toContain("Connected");
    expect(line.textContent).toBe('Connected Your CEO runs on App Co Anthropic. To change this, choose another account on the "What pays for the CEO" step.');
    expect(line.textContent).not.toContain("Settings → Funding");
  });

  it("a key that doesn't start the way the provider's keys do says what to copy, tied to the field, and saves nothing", async () => {
    const writes: Array<{ url: string; method: string; body: unknown }> = [];
    stub({ writes });
    render(<Setup companies={[withCeo]} go={() => {}} onChanged={() => {}} />);
    fireEvent.click(await screen.findByText("Anthropic API key"));
    const box = screen.getByLabelText("Anthropic key");
    fireEvent.change(box, { target: { value: "sk-ant-oat01-a-setup-token" } });
    fireEvent.click(screen.getByText("Save and connect"));
    const error = await screen.findByRole("alert");
    expect(error.textContent).toContain("That's a setup token, not an API key");
    expect(error.textContent).toContain("See the guide");
    expect(box.getAttribute("aria-describedby")).toBe(error.id);
    expect(box.getAttribute("aria-invalid")).toBe("true");
    const openAiWrites = writes.filter((c) => c.method !== "GET");
    expect(openAiWrites).toEqual([]);
  });

  it("saving an option over a key this company already holds replaces that key's value, instead of quietly keeping the old one", async () => {
    const writes: Array<{ url: string; method: string; body: unknown }> = [];
    stub({
      writes,
      grants: [{ id: "g9", envName: "ANTHROPIC_API_KEY", secretId: "s5", secretName: "App Co Anthropic API key", hint: null, deployTargetId: null, agentIds: [] }],
      sources: [{ id: "f5", name: "App Co Anthropic", kind: "api_payg", provider: "anthropic", secretId: "s5" }],
    });
    render(<Setup companies={[withCeo]} go={() => {}} onChanged={() => {}} />);
    fireEvent.click(await screen.findByText("Anthropic API key"));
    fireEvent.change(screen.getByLabelText("Anthropic key"), { target: { value: "sk-ant-api03-made-up" } });
    fireEvent.click(screen.getByText("Save and connect"));
    await screen.findByText(/stored encrypted/);
    // The pasted value is written onto the secret already held (so a revoked key is actually replaced), then the
    // existing grant is kept (no second grant) and the CEO re-linked. No second secret is made.
    const mine = writes.filter((c) => c.method !== "GET");
    expect(mine.map((c) => `${c.method} ${c.url}`)).toEqual(["PUT /api/secrets/s5/value", "PATCH /api/agents/a1"]);
    expect(mine[0]!.body).toEqual({ value: "sk-ant-api03-made-up" });
  });

  it("a retry after a later step fails does not replace the held key's value a second time", async () => {
    const writes: Array<{ url: string; method: string; body: unknown }> = [];
    let failCeo = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        writes.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : null });
        if (url === "/api/agents/a1" && method === "PATCH" && failCeo) {
          failCeo = false;
          return new Response(JSON.stringify({ error: "The server is busy. Try again." }), { status: 500 });
        }
        const body =
          url === "/api/setup-progress" ? { dismissed: false, step: 3, companyId: "c1" }
          : url.endsWith("/grants") ? [{ id: "g9", envName: "ANTHROPIC_API_KEY", secretId: "s5", secretName: "App Co Anthropic API key", hint: null, deployTargetId: null, agentIds: [] }]
          : url === "/api/funding-sources" && method === "GET" ? [{ id: "f5", name: "App Co Anthropic", kind: "api_payg", provider: "anthropic", secretId: "s5" }]
          : url.endsWith("/setup-checklist") ? [] : [];
        return new Response(JSON.stringify(body), { status: 200 });
      }),
    );
    render(<Setup companies={[withCeo]} go={() => {}} onChanged={() => {}} />);
    fireEvent.click(await screen.findByText("Anthropic API key"));
    fireEvent.change(screen.getByLabelText("Anthropic key"), { target: { value: "sk-ant-api03-made-up" } });
    fireEvent.click(screen.getByText("Save and connect"));
    await screen.findByRole("alert");
    fireEvent.click(screen.getByText("Save and connect"));
    await screen.findByText(/stored encrypted/);
    // The value was written once (not rotated again on retry), and the CEO link was tried again and succeeded.
    const valuePuts = writes.filter((c) => c.method === "PUT" && c.url === "/api/secrets/s5/value");
    expect(valuePuts).toHaveLength(1);
    expect(writes.filter((c) => c.method === "PATCH" && c.url === "/api/agents/a1")).toHaveLength(2);
  });

  it("the other API provider row sends the owner to Settings > Secrets rather than a box that would fail", async () => {
    stub();
    render(<Setup companies={[withCeo]} go={() => {}} onChanged={() => {}} />);
    fireEvent.click(await screen.findByText("Other API provider"));
    const otherDetail = screen.getByTestId("setup-connect-row-other").querySelector(".connect-detail")!;
    const otherText = otherDetail.textContent!;
    expect(otherText).toContain("These need more than one value, so you set them up in Settings instead of here.");
    const otherSteps = Array.from(otherDetail.querySelectorAll("ol li")).map((li) => li.textContent!);
    expect(otherSteps).toEqual([
      "Go to Settings → Secrets, choose Other under Add, and add each value below under exactly this name.",
      "Go to Settings → Funding and add a funding source for the provider.",
      'Come back to the "What pays for the CEO" step and choose it.',
    ]);
    expect(otherText).toContain("CLAUDE_CODE_USE_BEDROCK");
    expect(otherText).toContain("AWS_REGION");
    expect(otherText).toContain("AWS_BEARER_TOKEN_BEDROCK");
    expect(otherText).toContain("CLAUDE_CODE_USE_FOUNDRY");
    expect(otherText).toContain("ANTHROPIC_FOUNDRY_RESOURCE");
    expect(otherText).toContain("ANTHROPIC_FOUNDRY_API_KEY");
    expect(otherText).toContain("ANTHROPIC_BASE_URL");
    expect(otherText).toContain("ANTHROPIC_AUTH_TOKEN");
    expect(otherText).toContain("It must serve Claude models.");
    expect(otherText).not.toContain("Amazon Bedrock needs an access key");
    expect(screen.getByText("Open Settings → Secrets").getAttribute("href")).toBe("#/settings/c1/secrets");
    expect(screen.queryByText("Save and connect")).toBeNull();
  });

  it("ChatGPT plan and Google AI plan open with their sign-in steps and pay for the CEO with one click", async () => {
    stub();
    render(<Setup companies={[withCeo]} go={() => {}} onChanged={() => {}} />);
    await screen.findByRole("list", { name: "Ways to connect an agent" });

    // BOS-4886: ChatGPT plan is now switched on, needs only a browser (no runner-computer install step), and pays for the CEO in one click.
    fireEvent.click(await screen.findByText("ChatGPT plan"));
    const chatgptDetail = screen.getByTestId("setup-connect-row-chatgpt-plan").querySelector(".connect-detail")!;
    const chatgptItems = Array.from(chatgptDetail.querySelectorAll("ol li")).map((li) => li.textContent!);
    // Not "create your account" (that reads as opening one with OpenAI), nor "step is done" before the owner has signed in.
    expect(chatgptItems[0]).toBe("Press Pay for the CEO with ChatGPT plan below to add your ChatGPT plan to Boss Man and have it pay for the CEO.");
    expect(chatgptDetail.textContent).toContain("This sets your ChatGPT plan to pay for the CEO. The CEO can start once you have signed in (step 2).");
    expect(chatgptDetail.textContent).not.toContain("step is done");
    expect(chatgptItems[1]).toContain("Settings → Funding");
    expect(chatgptItems[1]).toContain("Continue with ChatGPT");
    expect(chatgptDetail.querySelector('a[href="#/settings/c1/funding"]')).toBeTruthy();
    expect(chatgptDetail.querySelector('a[href="#/settings/c1/permissions"]')).toBeTruthy();
    expect(chatgptDetail.textContent).toContain("built-in sandbox (the agent fence)");
    expect(chatgptDetail.textContent).not.toContain("Site steps not yet confirmed");
    expect(chatgptDetail.textContent).not.toContain("checked against ChatGPT's page");
    expect(chatgptDetail.textContent).not.toContain("Install ChatGPT on the computer the runner runs on");
    expect(screen.getByRole("button", { name: "Pay for the CEO with ChatGPT plan" })).toBeTruthy();

    fireEvent.click(await screen.findByText("Google AI plan"));
    const detail = screen.getByTestId("setup-connect-row-google-plan").querySelector(".connect-detail")!;
    const items = Array.from(detail.querySelectorAll("ol li")).map((li) => li.textContent!);
    expect(items[0]).toBe("Press Pay for the CEO with Google AI plan below.");
    expect(items[1]).toBe("Go to Settings → Funding, find Google on the list and press Sign in to Google.");
    expect(items[2]).toBe("Open the link it gives you on any device and sign in with your personal Google Account.");
    expect(items[3]).toBe("Copy the code Google shows, paste it back on that page and save.");
    expect(detail.textContent).not.toContain("Install");
    expect(detail.textContent).toContain("You don't need to install anything. Your sign-in is kept on the runner and is never sent to the Boss Man server. Not yet confirmed in a real Google account.");
    expect(detail.textContent).toContain("This chooses your Google AI plan for the CEO. You sign in next.");
    // The plan is paid for with one click on this row, not a value box that would fail, nor the full funding form.
    expect(screen.getByRole("button", { name: "Pay for the CEO with Google AI plan" })).toBeTruthy();
    expect(screen.queryByText("Save and connect")).toBeNull();
  });

  it("Google AI plan says it adds the plan and the CEO keeps its account when the CEO already runs on one (BOS-5078)", async () => {
    const funded: Company = { ...company, agents: [{ id: "a1", name: "CEO", role: "ceo", fundingSourceId: "f5" } as Company["agents"][number]] };
    stub({ sources: [{ id: "f5", name: "App Co Claude", kind: "subscription", provider: "anthropic", secretId: null }] });
    render(<Setup companies={[funded]} go={() => {}} onChanged={() => {}} />);
    fireEvent.click(await screen.findByText("Google AI plan"));
    const detail = screen.getByTestId("setup-connect-row-google-plan").querySelector(".connect-detail")!;
    expect(detail.textContent).toContain("This adds your Google AI plan. You sign in next. Your CEO keeps running on the account it has now.");
    expect(screen.getByRole("button", { name: "Set up Google AI plan" })).toBeTruthy();
  });

  it("pressing a plan row's one click makes its funding source and points the CEO at it, so step 7 is done", async () => {
    const writes: Array<{ url: string; method: string; body: unknown }> = [];
    stub({ writes });
    render(<Setup companies={[withCeo]} go={() => {}} onChanged={() => {}} />);
    fireEvent.click(await screen.findByText("Google AI plan"));
    fireEvent.click(await screen.findByRole("button", { name: "Pay for the CEO with Google AI plan" }));
    await screen.findByText(/Google AI plan is chosen for the CEO, but you still need to sign in. The CEO can't start until you do. Go to Settings → Funding and press Sign in to Google./);
    const mine = writes.filter((c) => c.method !== "GET" && c.url !== "/api/setup-progress");
    // A subscription source for Google with no value pasted, then the CEO set to Antigravity and Gemini.
    expect(mine.map((c) => `${c.method} ${c.url}`)).toEqual(["POST /api/funding-sources", "PATCH /api/agents/a1"]);
    expect(mine[0]!.body).toMatchObject({ kind: "subscription", provider: "google" });
    expect(mine[1]!.body).toEqual({ fundingSourceId: "f9", agentKind: "antigravity", model: null });
  });

  it("pressing a plan row's one click reuses the subscription source the company already holds", async () => {
    const writes: Array<{ url: string; method: string; body: unknown }> = [];
    stub({ writes, sources: [{ id: "f9", name: "App Co Google AI", kind: "subscription", provider: "google", secretId: null }] });
    render(<Setup companies={[withCeo]} go={() => {}} onChanged={() => {}} />);
    fireEvent.click(await screen.findByText("Google AI plan"));
    fireEvent.click(await screen.findByRole("button", { name: "Pay for the CEO with Google AI plan" }));
    await screen.findByText(/Google AI plan is chosen for the CEO, but you still need to sign in/);
    expect(writes.filter((c) => c.method === "POST" && c.url === "/api/funding-sources")).toEqual([]);
    const patch = writes.filter((c) => c.method === "PATCH" && c.url === "/api/agents/a1").at(-1)!;
    expect(patch.body).toEqual({ fundingSourceId: "f9", agentKind: "antigravity", model: null });
  });

  it("step 7 says to go back to the connect step until something there is saved, above the form", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        new Response(
          JSON.stringify(
            url === "/api/setup-progress" ? { dismissed: false, step: 6, companyId: "c1" }
            : url.endsWith("/setup-checklist") ? []
            : url === "/api/funding-sources" || url === "/api/companies/c1/funding-sources" ? []
            : url.endsWith("/projects") ? [project]
            : url.includes("check-presets") ? { standard: [], none: { id: "none", label: "Nothing", command: "", needs: [] }, detected: [], tools: null, error: null }
            : [],
          ),
          { status: 200 },
        ),
      ),
    );
    render(<Setup companies={[withCeo]} go={() => {}} onChanged={() => {}} />);
    const hint = await screen.findByTestId("setup-funding-hint");
    expect(hint.textContent).toContain("No account is connected yet, so your CEO has nothing to run on. Connect one and this step is done for you.");
    fireEvent.click(screen.getByText("Connect an account"));
    expect((await screen.findByRole("heading", { level: 1 })).textContent).toBe("How do you want to connect your first agent?");
  });

  it("step 7 asks to choose an existing account in the list below, with no connect button, when accounts exist (BOS-5078)", async () => {
    const existing = { id: "f9", name: "Our Claude", kind: "subscription", provider: "anthropic", monthlyGrantMicros: null, cycleAnchor: null };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        new Response(
          JSON.stringify(
            url === "/api/setup-progress" ? { dismissed: false, step: 6, companyId: "c1" }
            : url.endsWith("/setup-checklist") ? []
            : url === "/api/funding-sources" || url === "/api/companies/c1/funding-sources" ? [existing]
            : url.endsWith("/projects") ? [project]
            : url.includes("check-presets") ? { standard: [], none: { id: "none", label: "Nothing", command: "", needs: [] }, detected: [], tools: null, error: null }
            : [],
          ),
          { status: 200 },
        ),
      ),
    );
    render(<Setup companies={[withCeo]} go={() => {}} onChanged={() => {}} />);
    const hint = await screen.findByTestId("setup-funding-hint");
    await waitFor(() => expect(hint.textContent).toBe("An account is saved, but it isn't chosen for your CEO yet. Choose it in the list below."));
    expect(screen.queryByText("Connect an account")).toBeNull();
  });
});

describe("Before you go, leaving and the checklist count (BOS-2818)", () => {
  const items = [
    { id: "company", label: "Say what the company is for", done: true },
    { id: "runner", label: "Start the runner", done: true },
    { id: "credential", label: "Add a Claude sign-in code", done: false },
    { id: "ticket", label: "Write a first ticket", done: false },
  ];
  const stub = (step: number) => {
    const puts: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === "PUT") puts.push(JSON.parse(String(init.body)));
        const body = url === "/api/setup-progress" ? { dismissed: false, step, companyId: "c1", work: "docs" } : url.endsWith("/setup-checklist") ? items : url.endsWith("/projects") ? [] : [];
        return new Response(JSON.stringify(body), { status: 200 });
      }),
    );
    return puts;
  };

  it("lists what is ready and what stops agents, explains permission cards and links the phone push", async () => {
    stub(8);
    render(<Setup companies={[company]} go={() => {}} onChanged={() => {}} />);
    expect((await screen.findByRole("heading", { level: 1 })).textContent).toBe("Before you go");
    expect(await screen.findByText(/Start the runner/, { selector: "span" })).toBeTruthy();
    expect(screen.getByText(/Add a Claude sign-in code/, { selector: "span" })).toBeTruthy();
    expect(screen.queryByText(/Write a first ticket/, { selector: "span" })).toBeNull();
    // BOS-4818: an unanswered plan on a ticket stays open; the other requests still lapse.
    expect(screen.getByText(/treated as No/).textContent).toContain("A plan on a ticket waits until you answer it. A request to run something, or a plan from a chat, is treated as No");
    expect(screen.getByText("Get a push on your phone when agents need you").getAttribute("href")).toBe("#/settings/notifications");
    fireEvent.click(screen.getByText("Fix this"));
    expect((await screen.findByRole("heading", { level: 1 })).textContent).toBe("How do you want to connect your first agent?");
  });

  it("names each Fix this button by its item and says Ready or Still needed in words, not marks (BOS-3841)", async () => {
    items[1]!.done = false;
    try {
      stub(8);
      render(<Setup companies={[company]} go={() => {}} onChanged={() => {}} />);
      await screen.findByRole("heading", { level: 1, name: "Before you go" });
      const fixes = screen.getAllByRole("button", { name: /^Fix this/ }).map((b) => b.getAttribute("aria-label"));
      expect(fixes).toEqual(["Fix this: Start the runner", "Fix this: Add a Claude sign-in code"]);
      for (const mark of ["✓", "○"]) {
        const shown = [...document.querySelectorAll(".setup-before span")].filter((s) => s.textContent === mark);
        expect(shown.length).toBeGreaterThan(0);
        shown.forEach((s) => expect(s.getAttribute("aria-hidden")).toBe("true"));
      }
      expect(screen.getByText(/Say what the company is for/, { selector: "span" }).textContent).toContain("Ready: Say what the company is for");
      expect(screen.getByText(/Start the runner/, { selector: "span" }).textContent).toContain("Still needed: Start the runner");
    } finally {
      items[1]!.done = true;
    }
  });

  it("Leave setup for now closes the wizard without dismissing the checklist", async () => {
    const puts = stub(8);
    const go = vi.fn();
    render(<Setup companies={[company]} go={go} onChanged={() => {}} />);
    fireEvent.click(await screen.findByText("Leave setup for now"));
    expect(go).toHaveBeenCalledWith("board");
    expect(puts.some((p) => (p as { left?: boolean }).left === true)).toBe(true);
    expect(puts.some((p) => "dismissed" in (p as object))).toBe(false);
  });

  it("keeps saved step numbers in their old order: the connect step saves as 3, the workspace as 2 (resume after the swap)", async () => {
    const puts = stub(3);
    render(<Setup companies={[company]} go={() => {}} onChanged={() => {}} />);
    expect((await screen.findByRole("heading", { level: 1 })).textContent).toBe("How do you want to connect your first agent?");
    fireEvent.click(await screen.findByText("Skip this step"));
    await waitFor(() => expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Your agents' workspace"));
    expect(puts.some((p) => (p as { step?: number }).step === 2)).toBe(true);
  });

  it("shows 'Setup: 2 of 4 done' on the card", async () => {
    stub(0);
    render(<SetupChecklist companyId="c1" go={() => {}} />);
    expect(await screen.findByText("Setup: 2 of 4 done")).toBeTruthy();
  });
});

describe("setup wizard: real token tests (BOS-5087)", () => {
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
  const withCeo: Company = { ...company, agents: [{ id: "a1", name: "CEO", role: "ceo", fundingSourceId: null } as Company["agents"][number]] };
  const items = (over: Record<string, { done: boolean; label?: string; test?: unknown; tests?: unknown }> = {}) =>
    ["company", "project", "runner", "credential", "git", "checks", "funding", "ticket", "merged"].map((id) => ({ id, label: id, done: true, ...(over[id] ?? {}) }));
  const common = (step: number, work?: string) => ({ dismissed: false, step, companyId: "c1", ...(work ? { work } : {}) });
  const claudeRoutes = (over: Routes) =>
    stubFetchByUrl({
      "/api/setup-progress": common(3),
      "/api/companies/c1/projects": [],
      "/api/companies/c1/grants": [],
      "/api/secrets": [],
      "/api/funding-sources": [],
      "/api/companies/c1/setup-checklist": items(),
      ...over,
    });

  it("saving a Claude plan token runs the real test; refused stays unticked and a new working token ticks it", async () => {
    let saved = false;
    let checkCalls = 0;
    let reply: { ok: boolean; status: string; message: string } | null = null;
    let release: ((r: { ok: boolean; status: string; message: string }) => void) | null = null;
    claudeRoutes({
      "/api/companies/c1/grants": () => (saved ? [{ id: "g1", envName: "CLAUDE_CODE_OAUTH_TOKEN", secretId: "s1", secretName: "App Co Claude plan" }] : []),
      "/api/secrets": (_url: string, init?: RequestInit) => (init?.method === "POST" ? json({ secret: { id: "s1" }, warnings: [] }) : []),
      "/api/secrets/s1/value": () => json({}),
      "/api/secrets/s1/grants": () => {
        saved = true;
        return json({});
      },
      "/api/funding-sources": (_url: string, init?: RequestInit) => (init?.method === "POST" ? json({ id: "f1" }) : []),
      "/api/agents/a1": {},
      "/api/companies/c1/check-claude": () => {
        checkCalls++;
        if (checkCalls === 1)
          return new Promise<Response>((resolve) => {
            release = (r) => {
              reply = r;
              resolve(json(r));
            };
          });
        return json(reply);
      },
      "/api/companies/c1/setup-checklist": () => {
        const passed = reply?.status === "passed";
        return items({ credential: { done: passed, ...(reply ? { test: { status: reply.status, message: reply.message } } : {}) } });
      },
    });
    render(<Setup companies={[withCeo]} go={() => {}} onChanged={() => {}} />);
    fireEvent.click(await screen.findByText("Claude Pro or Max plan"));
    fireEvent.change(await screen.findByLabelText("The setup token"), { target: { value: "sk-ant-oat01-made-up" } });
    fireEvent.click(screen.getByText("Save and connect"));
    expect(await screen.findByText(/Boss Man is now asking Claude to answer with it/)).toBeTruthy();
    await waitFor(() => expect(checkCalls).toBe(1));
    release!({ ok: false, status: "refused", message: "Claude didn't accept this token. It may have expired, or part of it may be missing." });
    expect(await screen.findByText(/Claude didn't accept this token\. It may have expired/)).toBeTruthy();
    expect(screen.getByText("Not working")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Test again" })).toBeNull();
    expect(screen.queryByText(/stored encrypted/)).toBeNull();
    expect((screen.getByRole("button", { name: /^Next:/ }) as HTMLButtonElement).disabled).toBe(true);

    // Replace the refused token with a working one: saving runs the test again and ticks the step on a pass.
    reply = { ok: true, status: "passed", message: "Claude answered, so your token works." };
    fireEvent.change(screen.getByLabelText("The setup token"), { target: { value: "sk-ant-oat01-made-up-2" } });
    fireEvent.click(screen.getByText("Save and connect"));
    expect(await screen.findByText(/Claude answered, so your token works/)).toBeTruthy();
    expect(checkCalls).toBe(2);
    await waitFor(() => expect((screen.getByRole("button", { name: /^Next:/ }) as HTMLButtonElement).disabled).toBe(false));
  });

  it("a passed Claude plan test names the CEO's account and points to the What pays for the CEO step (BOS-5078)", async () => {
    const funded: Company = { ...company, agents: [{ id: "a1", name: "CEO", role: "ceo", fundingSourceId: "f2" } as Company["agents"][number]] };
    claudeRoutes({
      "/api/companies/c1/grants": [{ id: "g1", envName: "CLAUDE_CODE_OAUTH_TOKEN", secretId: "s1", secretName: "App Co Claude plan" }],
      "/api/funding-sources": [{ id: "f2", name: "App Co OpenAI", kind: "api_payg", provider: "openai", secretId: null }],
      "/api/companies/c1/setup-checklist": () =>
        items({ credential: { done: true, test: { status: "passed", message: "Claude answered, so your token works." } } }),
    });
    render(<Setup companies={[funded]} go={() => {}} onChanged={() => {}} />);
    const line = (await screen.findByText(/Claude answered, so your token works/)).closest("p")!;
    expect(line.textContent).toBe('Connected Claude answered, so your token works. Your CEO still runs on App Co OpenAI. To change this, choose another account on the "What pays for the CEO" step.');
  });

  it("a saved Claude plan token with no test on record says the token is saved before naming the CEO's account (BOS-5078)", async () => {
    const funded: Company = { ...company, agents: [{ id: "a1", name: "CEO", role: "ceo", fundingSourceId: "f2" } as Company["agents"][number]] };
    claudeRoutes({
      "/api/companies/c1/grants": [{ id: "g1", envName: "CLAUDE_CODE_OAUTH_TOKEN", secretId: "s1", secretName: "App Co Claude plan" }],
      "/api/funding-sources": [{ id: "f2", name: "App Co OpenAI", kind: "api_payg", provider: "openai", secretId: null }],
      "/api/companies/c1/setup-checklist": () => items({ credential: { done: true } }),
    });
    render(<Setup companies={[funded]} go={() => {}} onChanged={() => {}} />);
    const line = (await screen.findByText(/Your Claude token is saved/)).closest("p")!;
    expect(line.textContent).toBe('Connected Your Claude token is saved. Your CEO still runs on App Co OpenAI. To change this, choose another account on the "What pays for the CEO" step.');
    cleanup();
    claudeRoutes({
      "/api/companies/c1/grants": [{ id: "g1", envName: "CLAUDE_CODE_OAUTH_TOKEN", secretId: "s1", secretName: "App Co Claude plan" }],
      "/api/companies/c1/setup-checklist": () => items({ credential: { done: true } }),
    });
    render(<Setup companies={[withCeo]} go={() => {}} onChanged={() => {}} />);
    const none = (await screen.findByText(/Your Claude token is saved/)).closest("p")!;
    expect(none.textContent).toBe('Connected Your Claude token is saved. Your CEO isn\'t using it yet, so the CEO can\'t start. Choose it on the "What pays for the CEO" step.');
  });

  it("a Claude setup-token test that couldn't run is not tested yet, with the wizard reason and Test again", async () => {
    let reply: { ok: boolean; status: string; reason?: string; message: string } = {
      ok: false,
      status: "not_tested",
      reason: "runner_offline",
      message: "The test runs in your agents' workspace, which isn't connected. Once it is connected, test it again.",
    };
    claudeRoutes({
      "/api/companies/c1/grants": [{ id: "g1", envName: "CLAUDE_CODE_OAUTH_TOKEN", secretId: "s1", secretName: "App Co Claude plan" }],
      "/api/companies/c1/setup-checklist": () =>
        items({ runner: { done: false }, credential: { done: reply.status === "passed", test: { status: reply.status, ...(reply.reason ? { reason: reply.reason } : {}), message: reply.message } } }),
      "/api/companies/c1/check-claude": () => json(reply),
    });
    render(<Setup companies={[withCeo]} go={() => {}} onChanged={() => {}} />);
    expect(await screen.findByText("Not tested yet")).toBeTruthy();
    expect(screen.getByText(/isn't connected yet\. That is the next step\. Once it is connected, come back and test it again\./)).toBeTruthy();
    expect(screen.getByText(/You can press Skip this step and come back to this later\./)).toBeTruthy();
    expect(screen.queryByText(/refused/i)).toBeNull();
    expect((screen.getByRole("button", { name: /^Next:/ }) as HTMLButtonElement).disabled).toBe(true);
    reply = { ok: true, status: "passed", message: "Claude answered, so your token works." };
    fireEvent.click(screen.getByRole("button", { name: "Test again" }));
    expect(await screen.findByText(/Claude answered, so your token works/)).toBeTruthy();
    await waitFor(() => expect((screen.getByRole("button", { name: /^Next:/ }) as HTMLButtonElement).disabled).toBe(false));
  });

  it("a Claude test that couldn't run while the workspace was offline offers Test the token once the workspace is connected", async () => {
    let passed = false;
    claudeRoutes({
      "/api/companies/c1/grants": [{ id: "g1", envName: "CLAUDE_CODE_OAUTH_TOKEN", secretId: "s1", secretName: "App Co Claude plan" }],
      "/api/companies/c1/setup-checklist": () =>
        items({
          credential: {
            done: passed,
            test: { status: passed ? "passed" : "not_tested", reason: passed ? undefined : "runner_offline", message: passed ? "Claude answered, so your token works." : "The test runs in your agents' workspace, which isn't connected. Once it is connected, test it again." },
          },
        }),
      "/api/companies/c1/check-claude": () => {
        passed = true;
        return json({ ok: true, status: "passed", message: "Claude answered, so your token works." });
      },
    });
    render(<Setup companies={[withCeo]} go={() => {}} onChanged={() => {}} />);
    expect(await screen.findByText(/Your agents' workspace is connected now, so you can test it\./)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Test the token" }));
    expect(await screen.findByText(/Claude answered, so your token works/)).toBeTruthy();
  });

  it("a Claude test that stopped shows its technical detail last", async () => {
    claudeRoutes({
      "/api/companies/c1/grants": [{ id: "g1", envName: "CLAUDE_CODE_OAUTH_TOKEN", secretId: "s1", secretName: "App Co Claude plan" }],
      "/api/companies/c1/setup-checklist": () =>
        items({
          credential: {
            done: false,
            test: { status: "not_tested", reason: "other", message: "The test stopped before Claude answered. Wait a minute, then test it again.", detail: "socket hang up" },
          },
        }),
    });
    render(<Setup companies={[withCeo]} go={() => {}} onChanged={() => {}} />);
    expect(await screen.findByText(/The test stopped before Claude answered\./)).toBeTruthy();
    expect(screen.getByText("Technical detail: socket hang up")).toBeTruthy();
  });

  type GitReply = { ok: boolean; canPush: boolean; status: string; message: string; reason?: string; detail?: string; host?: string; repo?: string; actionsRefused?: boolean };
  type GitProject = { id: string; name: string; repoUrl: string | null; gitHost?: string | null };
  type GitState = { saved: boolean; checks: string[]; reply: (id: string) => GitReply; projects?: GitProject[]; defaultBranch?: string; failCheck?: boolean };
  const stubGit = (state: GitState) => {
    const check = (id: string) => () => {
      if (state.failCheck) throw new Error("Failed to fetch");
      state.checks.push(id);
      return json({ ...state.reply(id), ...(state.defaultBranch ? { defaultBranch: state.defaultBranch } : {}) });
    };
    return stubFetchByUrl({
      "/api/setup-progress": common(4, "code"),
      "/api/companies/c1/grants": () => (state.saved ? [{ id: "g1", envName: "GIT_TOKEN", secretId: "s1", secretName: "App Co git token" }] : []),
      "/api/companies/c1/projects": (_url: string, init?: RequestInit) => ((init?.method ?? "GET") === "GET" ? (state.projects ?? [project]) : json({})),
      "/api/projects/p1": () => json({}),
      "/api/projects/p2": () => json({}),
      "/api/projects/p1/check-git-token": check("p1"),
      "/api/projects/p2/check-git-token": check("p2"),
      "/api/secrets": (_url: string, init?: RequestInit) => (init?.method === "POST" ? json({ secret: { id: "s1" }, warnings: [] }) : []),
      "/api/secrets/s1/value": () => json({}),
      "/api/secrets/s1/grants": () => {
        state.saved = true;
        return json({});
      },
      "/api/companies/c1/setup-checklist": () => {
        const projects = state.projects ?? [project];
        const tests: Record<string, { status: string; message: string }> = {};
        for (const p of projects) {
          const r = state.reply(p.id);
          if (state.checks.includes(p.id)) tests[p.id] = { status: r.status, message: r.message };
        }
        const allPassed = projects.length > 0 && projects.every((p) => tests[p.id]?.status === "passed");
        return json(items({ git: { done: allPassed, tests } }));
      },
    });
  };

  const works = (id = "p1"): GitReply => ({ ok: true, canPush: true, status: "passed", host: "github", repo: id === "p1" ? "a/b" : "a/shop", message: `The token works: Boss Man can read ${id === "p1" ? "a/b" : "a/shop"} and save to it.` });
  const outcomes = [
    {
      name: "refused",
      reply: {
        ok: false,
        canPush: false,
        status: "refused",
        reason: "unauthorized",
        host: "github",
        repo: "a/b",
        message: "GitHub didn't accept this token. It may have expired, or part of it may be missing. Make a new one with the steps under \"How do I get a token?\" above.",
      },
      shows: /GitHub didn't accept this token\. It may have expired/,
    },
    {
      name: "read-only",
      reply: {
        ok: true,
        canPush: false,
        status: "read_only",
        reason: "read_only",
        host: "github",
        repo: "a/b",
        message: "This token can read a/b but not save to it, so agents couldn't deliver work. Open the token on GitHub and set Contents, Pull requests and Workflows to Read and write, then test it again.",
      },
      shows: /can read a\/b but not save to it/,
    },
    {
      name: "not tested",
      reply: {
        ok: false,
        canPush: false,
        status: "not_tested",
        reason: "unreachable",
        host: "github",
        repo: "a/b",
        detail: "getaddrinfo ENOTFOUND",
        message: "Not tested yet. Boss Man couldn't reach GitHub. Check the repo address and your internet connection, then test it again.",
      },
      shows: /Not tested yet\. Boss Man couldn't reach GitHub/,
    },
  ] as const;

  for (const o of outcomes) {
    it(`saving a git token that is ${o.name} stays unticked and Test again passes`, async () => {
      const state: GitState = { saved: false, checks: [], reply: () => ({ ...o.reply }) };
      stubGit(state);
      render(<Setup companies={[withCeo]} go={() => {}} onChanged={() => {}} />);
      expect(await screen.findByText("How do I get a token?")).toBeTruthy();
      fireEvent.change(await screen.findByLabelText("Git token"), { target: { value: "made-up-token" } });
      fireEvent.click(screen.getByRole("button", { name: "Save and test" }));
      expect(await screen.findByText(o.shows)).toBeTruthy();
      expect(state.checks).toEqual(["p1"]);
      expect((screen.getByRole("button", { name: /^Next:/ }) as HTMLButtonElement).disabled).toBe(true);
      // Not tested is never shown as a bad token, and its raw error is on its own line.
      if (o.name === "not tested") {
        expect(screen.queryByText(/refused/i)).toBeNull();
        expect(screen.getByText("Technical detail: getaddrinfo ENOTFOUND")).toBeTruthy();
      }
      state.reply = () => works("p1");
      fireEvent.click(screen.getByRole("button", { name: "Test again" }));
      expect(await screen.findByText("The token works: Boss Man can read a/b and save to it.")).toBeTruthy();
      await waitFor(() => expect((screen.getByRole("button", { name: /^Next:/ }) as HTMLButtonElement).disabled).toBe(false));
    });
  }

  it("a good git token saved against the repo ticks the step without pressing Test the token", async () => {
    const state: GitState = { saved: false, checks: [], reply: () => works("p1"), defaultBranch: "trunk" };
    stubGit(state);
    render(<Setup companies={[withCeo]} go={() => {}} onChanged={() => {}} />);
    expect(await screen.findByText("How do I get a token?")).toBeTruthy();
    fireEvent.change(await screen.findByLabelText("Git token"), { target: { value: "made-up-token" } });
    fireEvent.click(screen.getByRole("button", { name: "Save and test" }));
    expect(await screen.findByText("The token works: Boss Man can read a/b and save to it.")).toBeTruthy();
    expect(state.checks).toEqual(["p1"]);
    await waitFor(() => expect((screen.getByRole("button", { name: /^Next:/ }) as HTMLButtonElement).disabled).toBe(false));
  });

  it("with two repos, names each result and ticks only when every repo passes", async () => {
    const shop: GitReply = {
      ok: false,
      canPush: false,
      status: "refused",
      reason: "not_found",
      host: "github",
      repo: "a/shop",
      message: "GitHub couldn't find a/shop with this token. Check the repo address in step 2. If it is right, the token has no access to that repo: give it access on GitHub, then test it again.",
    };
    const state: GitState = {
      saved: false,
      checks: [],
      projects: [project, { ...project, id: "p2", name: "Shop", repoUrl: "https://github.com/a/shop.git" }],
      reply: (id) => (id === "p1" ? works("p1") : shop),
    };
    stubGit(state);
    render(<Setup companies={[withCeo]} go={() => {}} onChanged={() => {}} />);
    expect(await screen.findByText("How do I get a token?")).toBeTruthy();
    fireEvent.change(await screen.findByLabelText("Git token"), { target: { value: "made-up-token" } });
    fireEvent.click(screen.getByRole("button", { name: "Save and test" }));
    expect(await screen.findByText("Site: The token works: Boss Man can read a/b and save to it.")).toBeTruthy();
    expect(screen.getByText(/Shop: GitHub couldn't find a\/shop with this token/)).toBeTruthy();
    expect(screen.getByText("So far the token works on 1 of 2 repos. This step is ticked once it works on all of them.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Test again: Shop" })).toBeTruthy();
    expect((screen.getByRole("button", { name: /^Next:/ }) as HTMLButtonElement).disabled).toBe(true);
    state.reply = (id) => works(id);
    fireEvent.click(screen.getByRole("button", { name: "Test again: Shop" }));
    expect(await screen.findByText("Shop: The token works: Boss Man can read a/shop and save to it.")).toBeTruthy();
    await waitFor(() => expect(screen.queryByText(/This step is ticked once it works on all of them/)).toBeNull());
    await waitFor(() => expect((screen.getByRole("button", { name: /^Next:/ }) as HTMLButtonElement).disabled).toBe(false));
  });

  it("a pass that GitHub refused to show Actions for still offers Test again", async () => {
    const actions = "The token works: Boss Man can read a/b and save to it. It can't see the tests GitHub runs on your repo (GitHub Actions). If you use them, open the token on GitHub and set Actions to Read and write, then test it again. If you don't, there is nothing to do.";
    const state: GitState = { saved: true, checks: [], reply: () => ({ ...works("p1"), reason: "actions_refused", actionsRefused: true, message: actions }) };
    stubGit(state);
    render(<Setup companies={[withCeo]} go={() => {}} onChanged={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "Test the token" }));
    expect(await screen.findByText(actions)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Test again" })).toBeTruthy();
    state.reply = () => works("p1");
    fireEvent.click(screen.getByRole("button", { name: "Test again" }));
    expect(await screen.findByText("The token works: Boss Man can read a/b and save to it.")).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Test again" })).toBeNull());
  });

  it("with no repo, saving a git token tests nothing and the step can still be skipped", async () => {
    const noRepo = { ...project, repoUrl: null, gitHost: null };
    const state: GitState = { saved: false, checks: [], projects: [noRepo], reply: () => works("p1") };
    stubGit(state);
    render(<Setup companies={[withCeo]} go={() => {}} onChanged={() => {}} />);
    expect(await screen.findByText("How do I get a token?")).toBeTruthy();
    fireEvent.change(await screen.findByLabelText("Git token"), { target: { value: "made-up-token" } });
    fireEvent.click(screen.getByRole("button", { name: "Save and test" }));
    expect(await screen.findByText("There is no repo to test the token on yet. Add your project's repo address in step 2, then come back and test it. If you don't have a repo, press Skip this step.")).toBeTruthy();
    expect(state.checks).toEqual([]);
    fireEvent.click(screen.getByText("Skip this step"));
    await waitFor(() => expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Checks before merging"));
  });

  it("a saved git token's help points to Settings → Secrets and Rotate", async () => {
    const state: GitState = { saved: true, checks: [], reply: () => works("p1") };
    stubGit(state);
    render(<Setup companies={[withCeo]} go={() => {}} onChanged={() => {}} />);
    expect(
      await screen.findByText(/Go to Settings → Secrets, open App Co git token under All stored secrets, paste the token into "Rotate: new value" and press Rotate\. Then come back here and test it again\./),
    ).toBeTruthy();
  });

  it("with two repos and none passing, says the step ticks once it works on all of them", async () => {
    const notTested = (id: string): GitReply => ({
      ok: false,
      canPush: false,
      status: "not_tested",
      reason: "unreachable",
      host: "github",
      repo: id === "p1" ? "a/b" : "a/shop",
      message: "Not tested yet. Boss Man couldn't reach GitHub. Check the repo address and your internet connection, then test it again.",
    });
    const state: GitState = {
      saved: true,
      checks: [],
      projects: [project, { ...project, id: "p2", name: "Shop", repoUrl: "https://github.com/a/shop.git" }],
      reply: notTested,
    };
    stubGit(state);
    render(<Setup companies={[withCeo]} go={() => {}} onChanged={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "Test the token: Site" }));
    fireEvent.click(await screen.findByRole("button", { name: "Test the token: Shop" }));
    expect(await screen.findByText("This step is ticked once the token works on all 2 repos.")).toBeTruthy();
  });

  it("when the page gets no answer from Boss Man, says the test didn't finish with Test again", async () => {
    const state: GitState = { saved: true, checks: [], reply: () => works("p1"), failCheck: true };
    stubGit(state);
    render(<Setup companies={[withCeo]} go={() => {}} onChanged={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "Test the token" }));
    expect(await screen.findByText("Not tested yet. The test didn't finish. Wait a minute, then test it again.")).toBeTruthy();
    expect(screen.getByText("Technical detail: Can't reach the Boss Man server.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Test again" })).toBeTruthy();
    expect((screen.getByRole("button", { name: /^Next:/ }) as HTMLButtonElement).disabled).toBe(true);
  });
});
