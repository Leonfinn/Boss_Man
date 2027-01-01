// BOS-4840: when a project's repo address changes, the server attaches the current saved repoUrl
// to every remote-touching runner job on the way out, without requiring a run to start first.
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { REPO_URL_COMMAND_TYPES, RunnerCommand, ServerMessage } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";

const OLD_URL = "https://example.com/old-org/app.git";
const NEW_URL = "https://example.com/new-org/app.git";
const SHA = "a".repeat(40);

let closeDb: (() => Promise<void>) | null = null;
let closeApp: (() => Promise<void>) | null = null;

afterEach(async () => {
  await closeApp?.();
  await closeDb?.();
  closeApp = null;
  closeDb = null;
});

async function setup() {
  const { db, close } = await openPglite();
  closeDb = close;
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false });
  closeApp = () => built.app.close();
  const setupRes = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "owner", password: "correct horse battery" } });
  const cookie = `bm_session=${setupRes.cookies.find((c) => c.name === "bm_session")!.value}`;
  const companyId = (await built.app.inject({ method: "POST", url: "/api/companies", headers: { cookie }, payload: { name: "Acme" } })).json().company.id as string;
  const reg = (await built.app.inject({ method: "POST", url: `/api/companies/${companyId}/runner`, headers: { cookie } })).json() as { runnerId: string; token: string };
  const project = (
    await built.app.inject({
      method: "POST",
      url: `/api/companies/${companyId}/projects`,
      headers: { cookie },
      payload: { name: "App", repoUrl: OLD_URL, defaultBranch: "main" },
    })
  ).json() as { id: string };
  return { built, cookie, companyId, runnerId: reg.runnerId, projectId: project.id };
}

/** Builds a minimal valid RunnerCommand for each of the 14 optional-repoUrl command types. */
function sampleCommand(type: (typeof REPO_URL_COMMAND_TYPES)[number], requestId: string, projectId: string, ticketId: string): RunnerCommand {
  switch (type) {
    case "workspace.diff":
      return { type, requestId, projectId, ticketId, baseRef: "main" };
    case "workspace.branchState":
      return { type, requestId, projectId, ticketId, baseRef: "main" };
    case "workspace.landed":
      return { type, requestId, projectId, ticketId, baseRef: "main" };
    case "workspace.migrations":
      return { type, requestId, projectId, ticketId, target: "main", others: [] };
    case "workspace.clash":
      return { type, requestId, projectId, ticketId, target: "main" };
    case "workspace.mergeLine":
      return { type, requestId, projectId, ticketId, target: "main", branches: [] };
    case "workspace.trialMerge":
      return { type, requestId, projectId, target: "main", fetch: true, items: [{ ticketId, ahead: [] }] };
    case "workspace.mainLog":
      return { type, requestId, projectId, target: "main", max: 10 };
    case "workspace.secretScan":
      return { type, requestId, projectId, target: "main" };
    case "workspace.covers":
      return { type, requestId, projectId, ticketId, target: "main", signed: SHA };
    case "workspace.merge":
      return { type, requestId, projectId, ticketId, target: "main", message: "Merge ticket" };
    case "workspace.push":
      return { type, requestId, projectId, ticketId, target: "main" };
    case "workspace.adoptMerge":
      return { type, requestId, projectId, ticketId, target: "main" };
    case "workspace.carried":
      return { type, requestId, projectId, ticketId, target: "main", branches: [] };
  }
}

describe("changed project repo address on the server (BOS-4840)", () => {
  it("attaches the new repoUrl to every remote-touching runner job right after PATCH /api/projects/:id", async () => {
    const { built, cookie, runnerId, projectId } = await setup();
    const ticketId = randomUUID();
    const sent: RunnerCommand[] = [];
    built.runners.connect(runnerId, (cmd) => {
      sent.push(cmd);
      if ("requestId" in cmd) queueMicrotask(() => built.runners.resolveReply({ requestId: cmd.requestId, ok: true, data: {} }));
      return true;
    });

    // Change the project's repo address with no run started afterwards.
    const patch = await built.app.inject({
      method: "PATCH",
      url: `/api/projects/${projectId}`,
      headers: { cookie },
      payload: { repoUrl: NEW_URL },
    });
    expect(patch.statusCode).toBe(200);

    // Every single remote-touching job kind receives the new repoUrl on the wire.
    for (const type of REPO_URL_COMMAND_TYPES) {
      await built.runners.request(runnerId, (requestId) => sampleCommand(type, requestId, projectId, ticketId));
    }

    expect(sent).toHaveLength(REPO_URL_COMMAND_TYPES.length);
    for (const cmd of sent) {
      expect("repoUrl" in cmd && cmd.repoUrl).toBe(NEW_URL);
      // Confirm the wire message parses cleanly through ServerMessage.
      expect(() => ServerMessage.parse({ type: "command", id: randomUUID(), command: cmd })).not.toThrow();
    }
  }, 20_000);

  it("never leaks another company's project repoUrl onto a different company's runner", async () => {
    const { built, cookie, projectId } = await setup();
    const otherCompanyId = (await built.app.inject({ method: "POST", url: "/api/companies", headers: { cookie }, payload: { name: "Other Co" } })).json().company.id as string;
    const otherRunner = (await built.app.inject({ method: "POST", url: `/api/companies/${otherCompanyId}/runner`, headers: { cookie } })).json() as { runnerId: string };
    const sent: RunnerCommand[] = [];
    built.runners.connect(otherRunner.runnerId, (cmd) => {
      sent.push(cmd);
      if ("requestId" in cmd) queueMicrotask(() => built.runners.resolveReply({ requestId: cmd.requestId, ok: true, data: {} }));
      return true;
    });

    await built.runners.request(otherRunner.runnerId, (requestId) => ({
      type: "workspace.merge",
      requestId,
      projectId,
      ticketId: randomUUID(),
      target: "main",
      message: "Merge",
    }));

    expect(sent).toHaveLength(1);
    expect("repoUrl" in sent[0]! ? sent[0]!.repoUrl : undefined).toBeUndefined();
  });

  it("covers every projectId RunnerCommand variant so a newly added remote job cannot miss repoUrl", () => {
    // Commands that take a projectId but only operate locally (never fetch from or push to upstream).
    const LOCAL_ONLY = new Set(["workspace.release", "workspace.head", "workspace.file", "workspace.verify", "check.run", "check.bundle"]);
    // Commands that already require repoUrl from their callers.
    const ALWAYS_REQUIRED = new Set(["workspace.detect", "workspace.resolve", "workspace.tag"]);
    const optionalSet = new Set<string>(REPO_URL_COMMAND_TYPES);

    for (const option of RunnerCommand.options) {
      const shape = option.shape as Record<string, z.ZodTypeAny>;
      const type = (shape.type as z.ZodLiteral<string>).value;
      if (!("projectId" in shape)) continue;
      if (LOCAL_ONLY.has(type)) continue;
      if (ALWAYS_REQUIRED.has(type)) {
        expect("repoUrl" in shape).toBe(true);
        continue;
      }
      expect(optionalSet.has(type), `${type} has projectId: add it to REPO_URL_COMMAND_TYPES (with optional repoUrl) or to LOCAL_ONLY if it never touches upstream`).toBe(true);
      expect("repoUrl" in shape, `${type} must declare repoUrl in RunnerCommand`).toBe(true);
    }
  });

  it("remains backward compatible with an older runner schema that does not declare repoUrl", () => {
    const OldMergeSchema = z.object({
      type: z.literal("workspace.merge"),
      requestId: z.string(),
      projectId: z.string().uuid(),
      ticketId: z.string().uuid(),
      target: z.string().min(1),
      message: z.string().min(1),
    });
    const wire = {
      type: "workspace.merge" as const,
      requestId: "req-1",
      projectId: randomUUID(),
      ticketId: randomUUID(),
      repoUrl: NEW_URL,
      target: "main",
      message: "Merge",
    };
    // An older runner strips the unknown optional field instead of rejecting the command.
    const parsedByOld = OldMergeSchema.parse(wire);
    expect("repoUrl" in parsedByOld).toBe(false);
    // A newer runner accepts the command both with and without repoUrl.
    expect(RunnerCommand.parse(wire)).toMatchObject({ type: "workspace.merge", repoUrl: NEW_URL });
    const { repoUrl: _omitted, ...withoutUrl } = wire;
    expect(RunnerCommand.parse(withoutUrl)).toMatchObject({ type: "workspace.merge" });
  });
});
