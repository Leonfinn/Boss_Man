import { beforeEach, describe, expect, it, vi } from "vitest";
import { CONNECT_OPTIONS, connectAvailable, connectSaves, connectSetsUpElsewhere, harnessProviders, modelFitProblem, modelProvider, type ConnectOption } from "@boss-man/shared";
import type { Company } from "../src/api";

// BOS-4794: choosing any pickable row in the setup wizard leaves the CEO's program, account and model a valid set
// (the same rules the server saves with), and an unavailable row cannot be picked or save anything.
type Call = { path: string; method: string; body?: Record<string, unknown> };
const calls: Call[] = [];
vi.mock("../src/api", () => ({
  api: async (path: string, opts?: { method?: string; body?: Record<string, unknown> }) => {
    const method = opts?.method ?? "GET";
    calls.push({ path, method, body: opts?.body });
    if (method === "GET" && path === "/api/funding-sources") return [];
    if (method === "POST" && path === "/api/secrets") return { secret: { id: "s1" } };
    if (method === "POST" && path === "/api/funding-sources") return { id: "f1" };
    return {};
  },
}));
const { runConnect, runPlan } = await import("../src/pages/SetupClaude");

const company = (fundingSourceId: string | null): Company => ({
  id: "c1",
  name: "App Co",
  mission: "Reports for clients",
  paused: false,
  agents: [{ id: "a1", companyId: "c1", name: "CEO", role: "ceo", agentKind: "claude", model: null, fundingSourceId, paused: false, starred: false, duty: null }],
});

function validSet(o: ConnectOption, body: Record<string, unknown>): boolean {
  const harness = body.agentKind as string;
  const model = body.model as string | null;
  if (model === null) return harness === o.harness && harnessProviders(harness).includes(o.provider);
  const owner = modelProvider(model);
  return harness === o.harness && harnessProviders(harness).includes(o.provider) && modelFitProblem(harness, o.provider, model) === null && (owner === null || owner === o.provider);
}

describe("the setup wizard's connect rows (BOS-4794)", () => {
  beforeEach(() => { calls.length = 0; });

  for (const o of CONNECT_OPTIONS) {
    if (!connectAvailable(o)) {
      it(`${o.id}: is unavailable yet, and picking it saves nothing`, async () => {
        const msg = await runPlan(o, company(null), {});
        expect(msg).toContain("isn't available yet");
        expect(calls.filter((c) => c.method === "PATCH")).toHaveLength(0);
      });
      continue;
    }
    if (connectSaves(o)) {
      it(`${o.id}: saving it sets the CEO's program, account and a model it serves`, async () => {
        const msg = await runConnect(o, company(null), "test-value", {}, {});
        expect(msg).toContain("Your CEO will run on");
        const created = calls.find((c) => c.method === "POST" && c.path === "/api/funding-sources");
        expect(created?.body).toMatchObject({ kind: o.kind, provider: o.provider, secretId: "s1" });
        const patched = calls.filter((c) => c.method === "PATCH");
        expect(patched).toHaveLength(1);
        expect(patched[0]!.path).toBe("/api/agents/a1");
        expect(patched[0]!.body).toMatchObject({ fundingSourceId: "f1", agentKind: o.harness, model: o.model });
        expect(validSet(o, patched[0]!.body!)).toBe(true);
        expect(patched[0]!.body).toHaveProperty("model");
      });
      continue;
    }
    if (connectSetsUpElsewhere(o)) {
      it(`${o.id}: saving it sets the CEO's program, account and a model it serves`, async () => {
        const msg = await runPlan(o, company(null), {});
        expect(msg).toContain(o.provider === "google" ? "is chosen for the CEO" : "now pays for the CEO");
        const patched = calls.filter((c) => c.method === "PATCH");
        expect(patched).toHaveLength(1);
        expect(patched[0]!.path).toBe("/api/agents/a1");
        expect(patched[0]!.body).toMatchObject({ fundingSourceId: "f1", agentKind: o.harness, model: o.model });
        expect(validSet(o, patched[0]!.body!)).toBe(true);
        expect(patched[0]!.body).toHaveProperty("model");
      });
      continue;
    }
    it(`${o.id}: is set in Settings, not picked in the wizard`, () => {
      expect(o.id).toBe("other");
      expect(connectSaves(o)).toBe(false);
      expect(connectSetsUpElsewhere(o)).toBe(false);
      expect(o.notAvailable).toBeUndefined();
    });
  }
});
