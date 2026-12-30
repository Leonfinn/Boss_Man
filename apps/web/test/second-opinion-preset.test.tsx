// @vitest-environment jsdom
// BOS-4799: the own-Ollama second-opinion preset fills a reachable network address and says how to set Ollama up.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Company } from "../src/api";
import { SecondOpinionSetting } from "../src/pages/settings/Permissions";
import { stubFetchByUrl } from "./stub-fetch";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const company = { id: "c1", name: "App Co", permissionJudge: "watch" } as unknown as Company;
const emptyWindow = { answered: 0, allowed: 0, denied: 0, fellBack: 0, pending: 0, reasons: [], bothVerdicts: 0, agreed: 0, agreement: null, perDay: [] };

describe("the own-Ollama second-opinion preset (BOS-4799)", () => {
  it("fills an example network address, not localhost, and explains the setup and allow step", async () => {
    stubFetchByUrl({
      "/api/companies/c1/second-opinion": { enabled: false, baseUrl: "", model: "", secretId: null },
      "/api/companies/c1/second-opinion/stats": { last24h: emptyWindow, last7d: emptyWindow, last30d: emptyWindow },
      "/api/secrets": [],
    });
    render(<SecondOpinionSetting company={company} />);
    fireEvent.click(await screen.findByRole("button", { name: "gpt-oss-safeguard-20b on your own Ollama" }));
    expect((screen.getByLabelText("Provider address") as HTMLInputElement).value).toBe("http://192.168.1.50:11434/v1");
    expect((screen.getByLabelText("Model") as HTMLInputElement).value).toBe("gpt-oss-safeguard:20b");
    const note = screen.getByRole("button", { name: "gpt-oss-safeguard-20b on your own Ollama" }).closest("li")?.textContent ?? "";
    expect(note).toContain("replace 192.168.1.50");
    expect(note).toContain("OLLAMA_HOST=0.0.0.0:11434");
    expect(note).toMatch(/no Network guard step is needed/i);
    const help = screen.getByLabelText("Provider address").closest(".field")?.textContent ?? "";
    expect(help).toContain("not localhost");
    expect(help).toContain("OLLAMA_HOST=0.0.0.0:11434");
    expect(help).toMatch(/no Network guard step is needed/i);
  });
});
