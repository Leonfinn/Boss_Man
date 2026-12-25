// @vitest-environment jsdom
// BOS-4243: the "GitHub CI" choice on a project's settings (ProjectRow). Shown only for a GitHub project; sent in the same
// save as the other fields; each value's plain-words help is on screen.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { GITHUB_CI_LABELS, GITHUB_CI_MODES } from "@boss-man/shared";
import type { Project } from "../src/api";
import { ProjectRow } from "../src/pages/Settings";
import { stubFetchByUrl } from "./stub-fetch";

afterEach(cleanup);

const project = (over: Partial<Project> = {}): Project => ({
  id: "p1",
  companyId: "c1",
  name: "Website",
  repoUrl: "https://github.com/example-org/site.git",
  defaultBranch: "main",
  landing: "merge",
  gitHost: "github",
  gitApiBase: "https://api.github.com",
  githubCi: "every_merge",
  verifyCommand: null,
  deepVerifyCommand: null,
  starred: false,
  ticketCostCapMicros: null,
  monthlyCapMicros: null,
  ...over,
});

const presets = { detected: [], standard: [], none: { id: "none", label: "Nothing", command: null, plain: "", needs: [] }, tools: null, error: null };

describe("GitHub CI setting on a project (BOS-4243)", () => {
  it("offers the four choices (the only place GitHub CI is decided, BOS-4370), shows the chosen one's help, and sends the choice with the save", async () => {
    const patched: unknown[] = [];
    stubFetchByUrl({
      "/api/projects/p1/check-presets": presets,
      "/api/projects/p1": (_url: string, init?: RequestInit) => {
        patched.push(JSON.parse(String(init?.body)));
        return project({ githubCi: "before_release" });
      },
    });
    render(<ProjectRow p={project()} />);
    const select = (await screen.findByLabelText("GitHub CI")) as HTMLSelectElement;
    expect(select.value).toBe("every_merge");
    expect([...select.options].map((o) => o.text)).toEqual(GITHUB_CI_MODES.map((m) => GITHUB_CI_LABELS[m].label));
    expect(screen.getByText(GITHUB_CI_LABELS.every_merge.help)).toBeTruthy();
    // The help no longer points at a company-wide switch: there is none.
    expect(GITHUB_CI_LABELS.every_merge.help).not.toContain("Wait for GitHub CI");
    fireEvent.change(select, { target: { value: "review_only" } });
    expect(screen.getByText(GITHUB_CI_LABELS.review_only.help)).toBeTruthy();

    fireEvent.change(select, { target: { value: "before_release" } });
    expect(screen.getByText(GITHUB_CI_LABELS.before_release.help)).toBeTruthy();
    expect(screen.getByText(/30 to 50 minutes/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /save/i }));
    await waitFor(() => expect(patched).toHaveLength(1));
    expect(patched[0]).toMatchObject({ githubCi: "before_release" });
  });

  it("a stored value is shown, and an unknown one counts as off (the default)", () => {
    stubFetchByUrl({ "/api/projects/p1/check-presets": presets });
    render(<ProjectRow p={project({ githubCi: "off" })} />);
    expect((screen.getByLabelText("GitHub CI") as HTMLSelectElement).value).toBe("off");
    cleanup();
    stubFetchByUrl({ "/api/projects/p1/check-presets": presets });
    render(<ProjectRow p={project({ githubCi: "somethingNew" as never })} />);
    expect((screen.getByLabelText("GitHub CI") as HTMLSelectElement).value).toBe("off");
  });

  // Round 2 (infra and adversarial reviews): the choice sits with the check commands, not the repo address, because "Before a
  // release only" needs the full check command in "For high-risk work, also": Setup's repo step has no such field, so a pick
  // there could only end in a refusal naming a field that is not on that screen.
  it("is on the checks row (Board config, Setup's checks step), not on Setup's repo row, and a change there is sent", async () => {
    const patched: Array<Record<string, unknown>> = [];
    stubFetchByUrl({
      "/api/projects/p1/check-presets": presets,
      "/api/projects/p1": (_url: string, init?: RequestInit) => {
        patched.push(JSON.parse(String(init?.body)));
        return project({ githubCi: "off" });
      },
    });
    render(<ProjectRow p={project()} only="repo" />);
    expect(screen.queryByLabelText("GitHub CI")).toBeNull();
    cleanup();
    render(<ProjectRow p={project()} only="checks" />);
    const select = (await screen.findByLabelText("GitHub CI")) as HTMLSelectElement;
    fireEvent.change(select, { target: { value: "off" } });
    fireEvent.click(screen.getByRole("button", { name: /save/i }));
    await waitFor(() => expect(patched).toHaveLength(1));
    expect(patched[0]).toMatchObject({ githubCi: "off" });
  });

  // Adversarial review: the Board config tab and Setup show only the check fields (only="checks"), read the project once and
  // keep it. A save there must not send the old GitHub CI value back over a change made in Settings in the meantime.
  it("a save that leaves the choice alone, or from a row that does not show it, does not send it", async () => {
    const patched: Array<Record<string, unknown>> = [];
    stubFetchByUrl({
      "/api/projects/p1/check-presets": { ...presets, standard: [{ id: "unit", label: "Run the tests", command: "pnpm test", plain: "", needs: [] }] },
      "/api/projects/p1": (_url: string, init?: RequestInit) => {
        patched.push(JSON.parse(String(init?.body)));
        return project();
      },
    });
    render(<ProjectRow p={project()} only="checks" />);
    expect(await screen.findByLabelText("GitHub CI")).toBeTruthy();
    await screen.findAllByRole("option", { name: "Run the tests" });
    fireEvent.change(screen.getByLabelText(/Before merging, Boss Man will/), { target: { value: "unit" } });
    fireEvent.click(screen.getByRole("button", { name: /save/i }));
    await waitFor(() => expect(patched).toHaveLength(1));
    expect(patched[0]).not.toHaveProperty("githubCi");
    cleanup();
    patched.length = 0;
    // The full row, with the select left as it was: not sent either.
    render(<ProjectRow p={project()} />);
    fireEvent.change(await screen.findByLabelText("Default branch"), { target: { value: "trunk" } });
    fireEvent.click(screen.getByRole("button", { name: /save/i }));
    await waitFor(() => expect(patched).toHaveLength(1));
    expect(patched[0]).not.toHaveProperty("githubCi");
  });

  it("is not shown for a project that is not on GitHub, and not sent with its save", async () => {
    const patched: Array<Record<string, unknown>> = [];
    stubFetchByUrl({
      "/api/projects/p1/check-presets": presets,
      "/api/projects/p1": (_url: string, init?: RequestInit) => {
        patched.push(JSON.parse(String(init?.body)));
        return project({ gitHost: "gitea" });
      },
    });
    render(<ProjectRow p={project({ gitHost: "gitea", repoUrl: "http://git.example.com/a/b.git" })} />);
    expect(screen.queryByLabelText("GitHub CI")).toBeNull();
    // Save stays disabled until something changes.
    fireEvent.change(screen.getByLabelText("Default branch"), { target: { value: "trunk" } });
    fireEvent.click(screen.getByRole("button", { name: /save/i }));
    await waitFor(() => expect(patched).toHaveLength(1));
    expect(patched[0]).not.toHaveProperty("githubCi");
  });
});
