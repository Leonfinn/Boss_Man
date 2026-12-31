// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { endsOnDay, KEY_ACCESS_LINES, type KeyAccess } from "@boss-man/shared";
import type { Company } from "../src/api";
import { Secrets } from "../src/pages/Secrets";
import { Credentials } from "../src/pages/Settings";
import { waitMs } from "./load-scaled-wait";
import { stubFetchByUrl } from "./stub-fetch";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const company: Company = { id: "c1", name: "Boss Man Co", mission: null, paused: false, agents: [] };
const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

describe("secrets page", () => {
  it("is the one place to add, grant and list credentials", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url === "/api/companies/c1/grants"
          ? json([{ id: "g1", secretId: "s1", envName: "GIT_TOKEN", secret: "Boss Man Github token", hint: "Y1S4", deployTargetId: null, agentIds: [], access: "runner" }])
          : url === "/api/secrets"
            ? json([{ id: "s1", name: "Boss Man Github token", kind: "generic", hint: "Y1S4", version: 1, createdAt: "2026-10-19T17:22:00Z", updatedAt: "2026-10-19T17:22:00Z" }])
            : json([]),
      ),
    );
    render(<Secrets companies={[company]} companyId="c1" />);
    expect(await screen.findByRole("heading", { name: "Boss Man Co's variables" })).toBeTruthy();
    expect(await screen.findByText("GIT_TOKEN")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Save" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "All stored secrets" })).toBeTruthy();
    expect((await screen.findAllByText("Boss Man Github token")).length).toBeGreaterThan(0);
  });

  it("shows a loader while the stored secrets load, not 'No secrets yet'", async () => {
    // Released at the end: the api layer shares one in-flight GET per URL, so a request left hanging would leak into the next test.
    let release: (r: Response) => void = () => {};
    vi.stubGlobal("fetch", vi.fn((url: string) => (url === "/api/secrets" ? new Promise<Response>((res) => (release = res)) : Promise.resolve(json([])))));
    render(<Secrets companies={[company]} companyId="c1" />);
    expect(await screen.findByText(/Loading the stored secrets/, undefined, { timeout: waitMs() })).toBeTruthy();
    expect(screen.queryByText(/No secrets yet/)).toBeNull();
    release(json([]));
    expect(await screen.findByText(/No secrets yet/)).toBeTruthy();
  });

  it("says the stored secrets could not load, and Retry loads them", async () => {
    let fail = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url === "/api/secrets"
          ? fail
            ? new Response(JSON.stringify({ error: "boom" }), { status: 500, headers: { "content-type": "application/json" } })
            : json([{ id: "s1", name: "Stored one", kind: "generic", hint: null, version: 1, createdAt: "2026-10-19T17:22:00Z", updatedAt: "2026-10-19T17:22:00Z" }])
          : json([]),
      ),
    );
    render(<Secrets companies={[company]} companyId="c1" />);
    expect(await screen.findByText(/Couldn't load the stored secrets/)).toBeTruthy();
    expect(screen.queryByText(/No secrets yet/)).toBeNull();
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Stored one")).toBeTruthy();
  });

  it("credentials list: loader while loading, error with Retry on failure, 'No credentials yet' only when empty", async () => {
    let release: (r: Response) => void = () => {};
    vi.stubGlobal("fetch", vi.fn((url: string) => (url === "/api/companies/c1/grants" ? new Promise<Response>((res) => (release = res)) : Promise.resolve(json([])))));
    render(<Credentials company={company} />);
    expect(await screen.findByText(/Loading the credentials/, undefined, { timeout: waitMs() })).toBeTruthy();
    expect(screen.queryByText(/No credentials yet/)).toBeNull();
    release(json([]));
    expect(await screen.findByText(/No credentials yet/)).toBeTruthy();
    cleanup();

    let fail = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url === "/api/companies/c1/grants"
          ? fail
            ? new Response(JSON.stringify({ error: "boom" }), { status: 500, headers: { "content-type": "application/json" } })
            : json([{ id: "g1", secretId: "s1", envName: "GIT_TOKEN", secretName: "Token", hint: null, deployTargetId: null, agentIds: [], access: "runner" }])
          : json([]),
      ),
    );
    render(<Credentials company={company} />);
    expect(await screen.findByText(/Couldn't load the credentials/)).toBeTruthy();
    expect(screen.queryByText(/No credentials yet/)).toBeNull();
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("GIT_TOKEN")).toBeTruthy();
  });

  it("a secret's details: loader, then error with Retry, never 'Not granted' or 'No run' before the data is in", async () => {
    const secret = { id: "s1", name: "Stored one", kind: "generic", hint: null, version: 1, createdAt: "2026-10-19T17:22:00Z", updatedAt: "2026-10-19T17:22:00Z" };
    let failGrants = true;
    let releaseLog: (r: Response) => void = () => {};
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        if (url === "/api/secrets") return Promise.resolve(json([secret]));
        if (url === "/api/secrets/s1/grants")
          return Promise.resolve(failGrants ? new Response(JSON.stringify({ error: "boom" }), { status: 500, headers: { "content-type": "application/json" } }) : json([]));
        if (url.startsWith("/api/secrets/s1/access-log")) return new Promise<Response>((res) => (releaseLog = res));
        return Promise.resolve(json([]));
      }),
    );
    render(<Secrets companies={[company]} companyId="c1" />);
    fireEvent.click(await screen.findByRole("button", { name: /Stored one/ }));
    expect(await screen.findByText(/Couldn't load who gets this secret/)).toBeTruthy();
    // The Loader prints its words only after LOADER_DELAY_MS (1 s), so wait past that, with a deadline.
    expect(await screen.findByText(/Loading the recent use/, undefined, { timeout: waitMs() })).toBeTruthy();
    expect(screen.queryByText(/Not granted to any company/)).toBeNull();
    expect(screen.queryByText(/No run has been given it yet/)).toBeNull();
    failGrants = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText(/Not granted to any company/)).toBeTruthy();
    releaseLog(json({ entries: [], summary: { total: 0, byCompany: [], byPurpose: { run: 0, deploy: 0, merge: 0, other: 0 }, perDay: new Array(30).fill(0) } }));
    expect(await screen.findByText(/No run has been given it yet/)).toBeTruthy();
    expect(screen.getByText(/Not read in the last 30 days/)).toBeTruthy();
    expect(screen.getByText(/Never used/)).toBeTruthy();
  });

  it("names the deploy target a secret is limited to, and falls back when it is unknown", async () => {
    const grant = (id: string, target: string) => ({ id, secretId: "s1", envName: `VAR_${id}`, secretName: "Token", hint: null, deployTargetId: target, agentIds: [], access: "commands" });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url === "/api/companies/c1/grants" ? json([grant("a", "t1"), grant("b", "gone")]) : url === "/api/companies/c1/deploy-targets" ? json([{ id: "t1", name: "Staging box" }]) : json([]),
      ),
    );
    render(<Secrets companies={[company]} companyId="c1" />);
    expect(await screen.findByText("Staging box")).toBeTruthy();
    expect(screen.getByText("One deploy target")).toBeTruthy();
  });

  it("removes a key from just this company", async () => {
    const calls: string[] = [];
    vi.stubGlobal("confirm", () => true);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push(`${init?.method ?? "GET"} ${url}`);
        return url === "/api/companies/c1/grants"
          ? json([{ id: "g1", secretId: "s1", envName: "GIT_TOKEN", secretName: "Boss Man Github token", hint: "Y1S4", deployTargetId: null, agentIds: [], access: "runner" }])
          : json([]);
      }),
    );
    render(<Secrets companies={[company]} companyId="c1" />);
    fireEvent.click(await screen.findByRole("button", { name: "Remove GIT_TOKEN from Boss Man Co" }));
    await vi.waitFor(() => expect(calls).toContain("DELETE /api/grants/g1"));
    expect(calls).not.toContain("DELETE /api/secrets/s1");
  });
});

describe("agents per key", () => {
  it("says under every key who can really use it, and the any-command line only where a command can (BOS-4438)", async () => {
    const grant = (envName: string, access: KeyAccess) => ({ id: envName, secretId: envName, envName, secretName: "Token", hint: "Y1S4", deployTargetId: null, agentIds: [], expiresAt: null, access });
    stubFetchByUrl({
      "/api/companies/c1/grants": [grant("NAS_KEY", "commands"), grant("GIT_TOKEN", "runner"), grant("GITHUB_WATCH_TOKEN", "server"), grant("SCRAPLING_MCP_TOKEN", "toolServer")],
      "/api/companies/c1/deploy-targets": [],
      "/api/secrets": [],
    });
    render(<Credentials company={company} />);
    const line = await screen.findByTestId("grant-access-line-NAS_KEY");
    expect(line.textContent).toBe(KEY_ACCESS_LINES.commands);
    expect(line.textContent).toMatch(/any command or script/);
    expect(line.textContent).toMatch(/cannot see or limit what it does on the other machine/);
    expect(line.textContent).toMatch(/only to the agents that need it/);
    for (const [envName, access] of [["GIT_TOKEN", "runner"], ["GITHUB_WATCH_TOKEN", "server"], ["SCRAPLING_MCP_TOKEN", "toolServer"]] as const) {
      const own = screen.getByTestId(`grant-access-line-${envName}`).textContent;
      expect(own).toBe(KEY_ACCESS_LINES[access]);
      expect(own).not.toMatch(/any command or script/);
    }
    // The line sits under its key in a row of its own, across the whole table, not squeezed into the Agents column.
    expect(line.closest("td")?.colSpan).toBe(6);
    expect(line.closest("tr")?.previousElementSibling?.textContent).toContain("NAS_KEY");
  });

  it("saves which agents get a key", async () => {
    const calls: string[] = [];
    const agent = (id: string, name: string) => ({ id, companyId: "c1", name, role: "worker" as const, agentKind: "claude", model: null, fundingSourceId: null, paused: false, starred: false, duty: null });
    const co: Company = { ...company, agents: [agent("a1", "Ada"), agent("a2", "Bo")] };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push(`${init?.method ?? "GET"} ${url} ${init?.body ?? ""}`);
        return url === "/api/companies/c1/grants" ? json([{ id: "g1", secretId: "s1", envName: "NAS_KEY", secretName: "Token", hint: "Y1S4", deployTargetId: null, agentIds: [], access: "commands" }]) : json([]);
      }),
    );
    render(<Secrets companies={[co]} companyId="c1" />);
    fireEvent.click(await screen.findByText("Every agent"));
    fireEvent.click(screen.getByRole("checkbox", { name: "Bo" }));
    fireEvent.click(screen.getByRole("button", { name: "Save agents for NAS_KEY" }));
    await vi.waitFor(() => expect(calls).toContain('PUT /api/grants/g1/agents {"agentIds":["a2"]}'));
  });

  it("keeps the agent limit on a git login's row, since it says whose runs use it", async () => {
    const grant = { id: "g1", secretId: "s1", envName: "GIT_TOKEN", secretName: "Token", hint: null, deployTargetId: null, agentIds: [], access: "runner" };
    vi.stubGlobal("fetch", vi.fn(async (url: string) => (url === "/api/companies/c1/grants" ? json([grant]) : json([]))));
    render(<Credentials company={company} />);
    expect(await screen.findByLabelText("Agents for GIT_TOKEN")).toBeTruthy();
  });

  it("BOS-5087: a refused Claude setup-token in Settings says how to replace it with Rotate", async () => {
    const grant = { id: "g1", secretId: "s1", envName: "CLAUDE_CODE_OAUTH_TOKEN", secretName: "App Co Claude plan", hint: null, deployTargetId: null, agentIds: [] };
    stubFetchByUrl({
      "/api/companies/c1/grants": [grant],
      "/api/companies/c1/deploy-targets": [],
      "/api/secrets": [],
      "/api/companies/c1/check-claude": () => json({ ok: false, status: "refused", message: "Claude didn't accept this token. It may have expired, or part of it may be missing." }),
    });
    render(<Credentials company={company} />);
    fireEvent.click(await screen.findByRole("button", { name: "Check with Claude" }));
    expect(
      await screen.findByRole("alert"),
    ).toHaveProperty(
      "textContent",
      'App Co Claude plan: Claude didn\'t accept this token. It may have expired, or part of it may be missing. To make a new one, run claude setup-token on your own computer and copy the whole token. Then open App Co Claude plan under All stored secrets below, paste the token into "Rotate: new value" and press Rotate. After that, press Check with Claude again.',
    );
  });
});

describe("Synthetic credential", () => {
  it("offers the Synthetic API key under the synthetic/<model> help text", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json([])));
    render(<Credentials company={company} />);
    const kind = (await screen.findByLabelText("Add")) as HTMLSelectElement;
    const synthetic = Array.from(kind.options).find((o) => o.text === "Synthetic API key");
    expect(synthetic?.value).toBeTruthy();
    fireEvent.change(kind, { target: { value: synthetic!.value } });
    await vi.waitFor(() => expect((screen.getByLabelText("Variable name") as HTMLInputElement).value).toBe("SYNTHETIC_API_KEY"));
    expect(screen.getByText(/Models are named synthetic\/<model>/)).toBeTruthy();
  });
});

describe("Merge gate token (second account) credential", () => {
  it("says the GitHub machine-account rules: the owner creates it, accepts the Terms, and says who runs it (BOS-4244)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json([])));
    render(<Credentials company={company} />);
    const kind = (await screen.findByLabelText("Add")) as HTMLSelectElement;
    const second = Array.from(kind.options).find((o) => o.text === "Merge gate token (second account)");
    fireEvent.change(kind, { target: { value: second!.value } });
    await vi.waitFor(() => expect((screen.getByLabelText("Variable name") as HTMLInputElement).value).toBe("GIT_CI_TOKEN"));
    expect(screen.getByText(/one machine account in addition to your own free account/)).toBeTruthy();
    expect(screen.getByText(/write in its profile that it is a machine account for this project and who runs it/)).toBeTruthy();
    expect(screen.getByText(/keep it for automated tasks only/)).toBeTruthy();
    // Rex (BOS-4244): criterion 1 asks for GitHub's page as a link, so a test must fail if the Terms URL is dropped.
    expect(screen.getByText(/https:\/\/docs\.github\.com\/en\/site-policy\/github-terms\/github-terms-of-service/)).toBeTruthy();
    // The old guess about what GitHub "may look at" is gone; the help now says what the Terms say.
    expect(screen.queryByText(/one of the things it may look at when it suspends accounts/)).toBeNull();
  });
});

describe("adding a credential", () => {  it("starts with no kind chosen and points a pasted JSON key at Other", async () => {
    const posts: Array<{ url: string; body: { name?: string } }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === "POST") posts.push({ url, body: JSON.parse(String(init.body)) });
        return json(init?.method === "POST" && url === "/api/secrets" ? { secret: { id: "s9" }, warnings: [] } : init?.method === "POST" ? {} : []);
      }),
    );
    render(<Secrets companies={[company]} companyId="c1" />);
    const kind = (await screen.findByLabelText("Add")) as HTMLSelectElement;
    expect(kind.value).toBe("");
    expect(kind.required).toBe(true);
    expect((screen.getByRole("button", { name: "Check" }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(kind, { target: { value: "0" } }); // Claude setup-token
    fireEvent.change(screen.getAllByLabelText("Value").at(-1)!, { target: { value: '{"type": "service_account", "private_key": "x"}' } });
    expect(screen.getByRole("alert").textContent).toContain("looks like a JSON key file");

    fireEvent.change(kind, { target: { value: String(Array.from(kind.options).findIndex((o) => o.text === "Other") - 1) } });
    expect(screen.queryByText(/looks like a JSON key file/)).toBeNull();

    // A blank name under Other takes the variable name, so it isn't typed twice.
    fireEvent.change(screen.getByLabelText("Variable name"), { target: { value: "GSC_SERVICE_ACCOUNT_JSON" } });
    expect((screen.getByLabelText("Name") as HTMLInputElement).placeholder).toBe("GSC_SERVICE_ACCOUNT_JSON");
    // BOS-4444: Save waits for the owner's choice of who gets the key.
    fireEvent.change(screen.getAllByLabelText("Value").at(-1)!, { target: { value: "plain-value" } });
    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("radio", { name: "Every agent in this company" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await vi.waitFor(() => expect(posts.find((p) => p.url === "/api/secrets")?.body.name).toBe("GSC_SERVICE_ACCOUNT_JSON"));
    // The next one starts blank: no kind, no variable name carried over.
    await vi.waitFor(() => expect((screen.getByLabelText("Variable name") as HTMLInputElement).value).toBe(""));
    expect(kind.value).toBe("");
  });

  // BOS-4444: a new key says who gets it before it is saved; ticking nothing is not "every agent".
  describe("who gets a new key", () => {
    const agent = (id: string, name: string) => ({ id, companyId: "c1", name, role: "worker" as const, agentKind: "claude", model: null, fundingSourceId: null, paused: false, starred: false, duty: null });
    const co: Company = { ...company, agents: [agent("a1", "Ada"), agent("a2", "Bo")] };

    async function fill() {
      const posts: Array<{ url: string; body: Record<string, unknown> }> = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string, init?: RequestInit) => {
          if (init?.method === "POST") posts.push({ url, body: JSON.parse(String(init.body)) });
          return json(init?.method === "POST" && url === "/api/secrets" ? { secret: { id: "s9" }, warnings: [] } : init?.method === "POST" ? {} : []);
        }),
      );
      render(<Credentials company={co} />);
      const kind = (await screen.findByLabelText("Add")) as HTMLSelectElement;
      fireEvent.change(kind, { target: { value: String(Array.from(kind.options).findIndex((o) => o.text === "Other") - 1) } });
      fireEvent.change(screen.getByLabelText("Variable name"), { target: { value: "NAS_KEY" } });
      fireEvent.change(screen.getAllByLabelText("Value").at(-1)!, { target: { value: "plain-value" } });
      return posts;
    }
    const save = () => screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;

    it("starts with nothing chosen, shows the every-agent warning, and cannot save yet", async () => {
      const posts = await fill();
      expect((screen.getByRole("radio", { name: "Every agent in this company" }) as HTMLInputElement).checked).toBe(false);
      expect((screen.getByRole("radio", { name: "Only the agents I tick" }) as HTMLInputElement).checked).toBe(false);
      // The same sentence as the line under a saved key, written once (BOS-4438).
      expect(screen.getByText(KEY_ACCESS_LINES.commands)).toBeTruthy();
      expect(save().disabled).toBe(true);
      fireEvent.submit(save().closest("form")!);
      await vi.waitFor(() => expect(screen.getByText(/Choose which agents get this key/)).toBeTruthy());
      expect(posts).toEqual([]);
    });

    it("'Only the agents I tick' with none ticked cannot be saved; with one ticked it sends just that agent", async () => {
      const posts = await fill();
      fireEvent.click(screen.getByRole("radio", { name: "Only the agents I tick" }));
      expect(save().disabled).toBe(true);
      expect(screen.getByText("Tick at least one agent.")).toBeTruthy();
      fireEvent.click(screen.getByRole("checkbox", { name: "Bo" }));
      expect(save().disabled).toBe(false);
      fireEvent.click(save());
      await vi.waitFor(() => expect(posts.find((p) => p.url === "/api/secrets/s9/grants")?.body).toEqual({ companyId: "c1", envName: "NAS_KEY", agentIds: ["a2"] }));
      expect(await screen.findByText(/Only Bo gets it as NAS_KEY/)).toBeTruthy();
      // The next key starts with nothing chosen again.
      expect((screen.getByRole("radio", { name: "Only the agents I tick" }) as HTMLInputElement).checked).toBe(false);
    });

    it("asks nothing about agents for a key no agent is handed, and says so", async () => {
      const posts = await fill();
      const kind = screen.getByLabelText("Add") as HTMLSelectElement;
      fireEvent.change(kind, { target: { value: String(Array.from(kind.options).findIndex((o) => o.text === "Git token (GitHub or Gitea)") - 1) } });
      expect(screen.queryByRole("radio", { name: "Every agent in this company" })).toBeNull();
      expect(screen.queryByText(/Anything an agent holds/)).toBeNull();
      expect(screen.getByText(/No agent is handed a key saved as/)).toBeTruthy();
      expect(save().disabled).toBe(false);
      fireEvent.click(save());
      await vi.waitFor(() => expect(posts.find((p) => p.url === "/api/secrets/s9/grants")?.body).toEqual({ companyId: "c1", envName: "GIT_TOKEN", everyAgent: true }));
      expect(await screen.findByText(/No agent is handed GIT_TOKEN\./)).toBeTruthy();
    });

    it("follows the variable name typed under Other, and drops a list ticked before it", async () => {
      const posts = await fill();
      fireEvent.click(screen.getByRole("radio", { name: "Only the agents I tick" }));
      fireEvent.click(screen.getByRole("checkbox", { name: "Bo" }));
      const env = screen.getByLabelText("Variable name");
      fireEvent.change(env, { target: { value: "NPM_TOKEN" } });
      expect(screen.queryByRole("radio", { name: "Only the agents I tick" })).toBeNull();
      fireEvent.change(env, { target: { value: "NAS_KEY" } });
      expect(screen.getByRole("radio", { name: "Only the agents I tick" })).toBeTruthy();
      fireEvent.change(env, { target: { value: "GITHUB_WATCH_TOKEN" } });
      fireEvent.click(save());
      await vi.waitFor(() => expect(posts.find((p) => p.url === "/api/secrets/s9/grants")?.body).toEqual({ companyId: "c1", envName: "GITHUB_WATCH_TOKEN", everyAgent: true }));
    });

    it("'Every agent' is an explicit choice and is sent as one", async () => {
      const posts = await fill();
      fireEvent.click(screen.getByRole("radio", { name: "Every agent in this company" }));
      fireEvent.click(save());
      await vi.waitFor(() => expect(posts.find((p) => p.url === "/api/secrets/s9/grants")?.body).toEqual({ companyId: "c1", envName: "NAS_KEY", everyAgent: true }));
      expect(await screen.findByText(/Every agent gets it as NAS_KEY/)).toBeTruthy();
    });
  });
});

describe("end date is opt-in (BOS-4012)", () => {
  const posts: Array<{ url: string; body: Record<string, unknown> }> = [];
  const stub = () =>
    stubFetchByUrl({
      "/api/companies/c1/grants": [],
      "/api/companies/c1/deploy-targets": [],
      "/api/secrets/s9/grants": {},
      "/api/secrets": (_url: string, init?: RequestInit) => {
        if (init?.method === "POST") {
          posts.push({ url: "/api/secrets", body: JSON.parse(String(init.body)) as Record<string, unknown> });
          return { secret: { id: "s9" }, warnings: [] };
        }
        return [];
      },
    });
  afterEach(() => posts.splice(0));

  const fillClaudeToken = async () => {
    const kind = (await screen.findByLabelText("Add")) as HTMLSelectElement;
    fireEvent.change(kind, { target: { value: "0" } }); // Claude setup-token, a kind that can expire
    fireEvent.change(screen.getAllByLabelText("Value").at(-1)!, { target: { value: "sk-ant-oat01-abcdefghijklmnop" } });
    // Save stays off until someone says who gets the key (BOS-4444).
    fireEvent.click(screen.getByRole("radio", { name: "Every agent in this company" }));
  };

  it("starts unticked, shows no date box, and saves with no end date", async () => {
    stub();
    render(<Credentials company={company} />);
    await fillClaudeToken();
    const tick = screen.getByLabelText("This secret expires") as HTMLInputElement;
    expect(tick.checked).toBe(false);
    expect(screen.queryByLabelText("Ends on")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await vi.waitFor(() => expect(posts.find((p) => p.url === "/api/secrets")?.body).toBeTruthy());
    expect(posts.find((p) => p.url === "/api/secrets")!.body).not.toHaveProperty("endsOn");
  });

  it("ticking shows a date box and saves the date with the secret", async () => {
    stub();
    render(<Credentials company={company} />);
    await fillClaudeToken();
    fireEvent.click(screen.getByLabelText("This secret expires"));
    const date = screen.getByLabelText("Ends on") as HTMLInputElement;
    expect(date.value).toBe("");
    const chosen = day(30);
    fireEvent.change(date, { target: { value: chosen } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await vi.waitFor(() => expect(posts.find((p) => p.url === "/api/secrets")?.body.endsOn).toBe(chosen));
  });

  it("refuses to save while ticked with no date, and names what to do", async () => {
    stub();
    const { container } = render(<Credentials company={company} />);
    await fillClaudeToken();
    fireEvent.click(container.querySelector("#cred-expires") as HTMLInputElement);
    expect((container.querySelector("#cred-expires") as HTMLInputElement).checked).toBe(true);
    // Click the real Save button, so the browser's own validation runs as it does for the owner.
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect((await screen.findByRole("alert")).textContent).toContain("untick 'This secret expires'");
    expect(posts.find((p) => p.url === "/api/secrets")).toBeUndefined();
  });
});

describe("editing a stored secret's end date (BOS-4012)", () => {
  const calls: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];
  type StoredSecret = { id: string; name: string; kind: string; hint: string; version: number; createdAt: string; updatedAt: string; expiresAt: string | null };
  let list: StoredSecret[] = [];
  let firstDate = "";
  const resetList = () => {
    firstDate = day(30);
    list = [
      { id: "s1", name: "Ends one", kind: "claude_oauth_token", hint: "1234", version: 1, createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-01T00:00:00Z", expiresAt: firstDate },
      { id: "s2", name: "Never ends", kind: "claude_oauth_token", hint: "5678", version: 1, createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-01T00:00:00Z", expiresAt: null },
    ];
  };
  const log = { entries: [], summary: { total: 0, byCompany: [], byPurpose: { run: 0, deploy: 0, merge: 0, other: 0 }, perDay: new Array(30).fill(0) } };
  const write = (id: string) => (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    calls.push({ url, method, body });
    const row = list.find((s) => s.id === id)!;
    if (method === "PATCH") {
      row.expiresAt = (body.endsOn as string | null) ?? null;
      return { secret: row };
    }
    row.version += 1;
    row.expiresAt = (body.endsOn as string | null) ?? null;
    row.updatedAt = new Date().toISOString();
    return { secret: row, warnings: [] };
  };
  const stub = () => {
    calls.splice(0);
    resetList();
    stubFetchByUrl({
      "/api/companies/c1/grants": [],
      "/api/companies/c1/deploy-targets": [],
      "/api/secrets": () => list,
      "/api/secrets/s1": write("s1"),
      "/api/secrets/s2": write("s2"),
      "/api/secrets/s1/value": write("s1"),
      "/api/secrets/s2/value": write("s2"),
      "/api/secrets/s1/grants": [],
      "/api/secrets/s2/grants": [],
      "/api/secrets/s1/access-log": log,
      "/api/secrets/s2/access-log": log,
    });
  };
  afterEach(() => calls.splice(0));

  it("shows the tickbox ticked with the saved date, and unticking it stores null", async () => {
    stub();
    const { container } = render(<Secrets companies={[company]} companyId="c1" />);
    fireEvent.click(await screen.findByRole("button", { name: /Ends one/ }));
    await screen.findByRole("button", { name: "Save end date" });
    const tick = container.querySelector("#edit-expires-s1") as HTMLInputElement;
    expect(tick.checked).toBe(true);
    expect((container.querySelector("#edit-ends-s1") as HTMLInputElement).value).toBe(firstDate);
    fireEvent.click(tick);
    fireEvent.click(screen.getByRole("button", { name: "Save end date" }));
    await vi.waitFor(() => expect(calls.find((c) => c.method === "PATCH" && c.url === "/api/secrets/s1")?.body.endsOn).toBeNull());
  });

  it("opens unticked for a secret with no end date", async () => {
    stub();
    const { container } = render(<Secrets companies={[company]} companyId="c1" />);
    fireEvent.click(await screen.findByRole("button", { name: /Never ends/ }));
    await screen.findByRole("button", { name: "Save end date" });
    const tick = container.querySelector("#edit-expires-s2") as HTMLInputElement;
    expect(tick.checked).toBe(false);
    expect(container.querySelector("#edit-ends-s2")).toBeNull();
  });

  it("refuses Save end date while ticked with no date, by clicking the button", async () => {
    stub();
    const { container } = render(<Secrets companies={[company]} companyId="c1" />);
    fireEvent.click(await screen.findByRole("button", { name: /Never ends/ }));
    await screen.findByRole("button", { name: "Save end date" });
    fireEvent.click(container.querySelector("#edit-expires-s2") as HTMLInputElement);
    await vi.waitFor(() => expect(container.querySelector("#edit-ends-s2")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Save end date" }));
    expect((await screen.findByRole("alert")).textContent).toContain("untick 'This secret expires'");
    expect(calls.find((c) => c.method === "PATCH")).toBeUndefined();
  });

  it("refuses Rotate while ticked with no date, by clicking the button", async () => {
    stub();
    const { container } = render(<Secrets companies={[company]} companyId="c1" />);
    fireEvent.click(await screen.findByRole("button", { name: /Ends one/ }));
    await screen.findByRole("button", { name: "Save end date" });
    fireEvent.change(container.querySelector("#rotate-s1")!, { target: { value: "sk-ant-oat01-rotated" } });
    fireEvent.click(container.querySelector("#rotate-expires-s1") as HTMLInputElement);
    await vi.waitFor(() => expect(container.querySelector("#rotate-ends-s1")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Rotate" }));
    expect((await screen.findByRole("alert")).textContent).toContain("untick 'The new value expires'");
    expect(calls.find((c) => c.method === "PUT")).toBeUndefined();
  });

  it("re-syncs the end-date form after Rotate, so an old date isn't saved onto the new token", async () => {
    stub();
    const { container } = render(<Secrets companies={[company]} companyId="c1" />);
    fireEvent.click(await screen.findByRole("button", { name: /Ends one/ }));
    await screen.findByRole("button", { name: "Save end date" });
    expect((container.querySelector("#edit-expires-s1") as HTMLInputElement).checked).toBe(true);
    expect((container.querySelector("#edit-ends-s1") as HTMLInputElement).value).toBe(firstDate);
    // Rotate with a new end date: the edit form follows the new token's date.
    const newDate = day(60);
    fireEvent.change(container.querySelector("#rotate-s1")!, { target: { value: "sk-ant-oat01-rotated1" } });
    fireEvent.click(container.querySelector("#rotate-expires-s1") as HTMLInputElement);
    await vi.waitFor(() => expect(container.querySelector("#rotate-ends-s1")).toBeTruthy());
    fireEvent.change(container.querySelector("#rotate-ends-s1")!, { target: { value: newDate } });
    fireEvent.click(screen.getByRole("button", { name: "Rotate" }));
    await vi.waitFor(() => expect((container.querySelector("#edit-ends-s1") as HTMLInputElement | null)?.value).toBe(newDate), { timeout: waitMs() });
    // Rotate again with no end date: the edit form goes back to unticked with no date box.
    fireEvent.change(container.querySelector("#rotate-s1")!, { target: { value: "sk-ant-oat01-rotated2" } });
    fireEvent.click(screen.getByRole("button", { name: "Rotate" }));
    await vi.waitFor(() => expect((container.querySelector("#edit-expires-s1") as HTMLInputElement).checked).toBe(false), { timeout: waitMs() });
    expect(container.querySelector("#edit-ends-s1")).toBeNull();
  });

  it("the list shows 'no end date' for a secret that has none, never a date", async () => {
    stub();
    render(<Secrets companies={[company]} companyId="c1" />);
    const heads = await screen.findAllByRole("button", { name: /Never ends/ });
    expect(heads.some((h) => /no end date/.test(h.textContent ?? ""))).toBe(true);
    expect(heads.some((h) => h.textContent?.includes(`ends ${endsOnDay(firstDate)}`) ?? false)).toBe(false);
  });
});
