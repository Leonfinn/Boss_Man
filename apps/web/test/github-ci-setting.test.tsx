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
  verifyCommand: null,
  deepVerifyCommand: null,
  starred: false,
  ticketCostCapMicros: null,
  monthlyCapMicros: null,
  ...over,
});

const presets = { detected: [], standard: [], none: { id: "none", label: "Nothing", command: null, plain: "", needs: [] }, tools: null, error: null };

describe("GitHub CI setting on a project (BOS-4243)", () => {
  it("offers the three choices, shows the chosen one's help, and sends the choice with the save", async () => {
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
    // Existing projects start on "Every merge": nothing changes until the owner chooses.
    expect(select.value).toBe("every_merge");
    expect([...select.options].map((o) => o.text)).toEqual(GITHUB_CI_MODES.map((m) => GITHUB_CI_LABELS[m].label));
    expect(screen.getByText(GITHUB_CI_LABELS.every_merge.help)).toBeTruthy();

    fireEvent.change(select, { target: { value: "before_release" } });
    expect(screen.getByText(GITHUB_CI_LABELS.before_release.help)).toBeTruthy();
    expect(screen.getByText(/30 to 50 minutes/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /save/i }));
    await waitFor(() => expect(patched).toHaveLength(1));
    expect(patched[0]).toMatchObject({ githubCi: "before_release" });
  });

  it("a stored value is shown, and an unknown one counts as every merge", () => {
    stubFetchByUrl({ "/api/projects/p1/check-presets": presets });
    render(<ProjectRow p={project({ githubCi: "off" })} />);
    expect((screen.getByLabelText("GitHub CI") as HTMLSelectElement).value).toBe("off");
    cleanup();
    stubFetchByUrl({ "/api/projects/p1/check-presets": presets });
    render(<ProjectRow p={project({ githubCi: "somethingNew" as never })} />);
    expect((screen.getByLabelText("GitHub CI") as HTMLSelectElement).value).toBe("every_merge");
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
