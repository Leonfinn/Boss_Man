// `company_settings` (BOS-3465): the CEO's read-only view of what its own company has saved in Settings, section by section,
// under the names the Settings pages use. A secret is only ever "set" or "not set" (services/company-settings-read.ts).
// The company is the caller's own, taken from the run's scope: the tool takes no company argument, so it cannot be pointed at another.
import { and, eq } from "drizzle-orm";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Db } from "./db/client.js";
import { agents } from "./db/schema.js";
import { readCompanySettings, SETTINGS_SECTIONS } from "./services/company-settings-read.js";
import { CAP, cut, fail, text, type Scope } from "./mcp-common.js";
import { TOOL_AUDIENCE } from "./mcp-audience.js";

export const COMPANY_SETTINGS_DESCRIPTION = `CEO only, read-only: what your company has saved in Settings, section by section, under the names the Settings pages use (${SETTINGS_SECTIONS.join("; ")}). Use it to answer "what is this set to?" instead of guessing from the code or saying you can't see. Pass section (one or more of those names) to read only those. A token, key, password, git token or funding credential is never shown: each reads "set" or "not set". Some Settings pages are not company settings (updates, email, limits, devices) and are not read here; the answer says so. It changes nothing and reads only your own company.`;

export function registerCompanySettings(server: Pick<McpServer, "registerTool">, db: Db, scope: Scope) {
  server.registerTool(
    "company_settings",
    {
      description: COMPANY_SETTINGS_DESCRIPTION,
      inputSchema: {
        section: z.array(z.string().min(1).max(100)).max(SETTINGS_SECTIONS.length).optional(),
        offset: z.number().int().min(0).optional(),
      },
    },
    async ({ section, offset }) => {
      // The agent must be this company's own CEO: an agent id from another company is no CEO here.
      const [me] = scope.agentId ? await db.select({ role: agents.role }).from(agents).where(and(eq(agents.id, scope.agentId), eq(agents.companyId, scope.companyId))) : [];
      if (me?.role !== "ceo") return fail(TOOL_AUDIENCE.company_settings!.refusal);
      const unknown = (section ?? []).filter((s) => !SETTINGS_SECTIONS.some((n) => n.toLowerCase() === s.toLowerCase()));
      if (unknown.length) return fail(`No Settings section called ${unknown.map((u) => `"${u}"`).join(", ")}. The sections are: ${SETTINGS_SECTIONS.join("; ")}.`);
      const r = await readCompanySettings(db, scope.companyId, section);
      if (!r) return fail("This company was not found.");
      return text(cut(JSON.stringify(r, null, 2), CAP, (next) => `call again with offset ${next}, or ask for one section at a time.`, offset ?? 0));
    },
  );
}
