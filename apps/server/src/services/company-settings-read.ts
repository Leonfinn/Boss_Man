// BOS-3465: what one company has saved in Settings, read-only, section by section under the names the Settings pages use.
// Only the CEO's `company_settings` tool calls this (mcp-company-settings.ts). It runs SELECTs and nothing else.
//
// Secrets never come back, in any form. A credential shows as "set" or "not set" and nothing more: not the value, not its
// hint (the saved last characters), not a fingerprint. The columns that hold a value (secrets.ciphertext, wrappedKey, hint,
// feedback_settings.portal_token, a tool server's header value) are never selected. Free text the owner typed (standing rules,
// templates, a note) goes through the shared redactor in case a token was pasted into it, and an address loses any user
// name, password, query string and fragment.
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { purposeLabel, redact, toggleWords, PURPOSE_TOGGLES, type PurposeToggles } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import {
  agents, companies, companyNetworkExtras, deployTargets, feedbackSettings, fundingSources, mcpServers, projects, secretGrantAgents, secretGrants, secrets,
  settings, wikiSemanticSettings,
} from "../db/schema.js";
import { readInHandLimits } from "./agent-wip.js";
import { togglesOf } from "./purpose.js";
import { SecondOpinionSettings } from "./second-opinion.js";

/** How a credential reads: the only thing the tool ever says about one. */
export const SET = "set";
export const NOT_SET = "not set";
const setOr = (v: unknown) => (v === null || v === undefined || v === "" ? NOT_SET : SET);

/** The Settings page names, in the order the pages list them. */
export const SETTINGS_SECTIONS = [
  "Funding",
  "Secrets",
  "Tools and deploys",
  "Reviews",
  "Team and CEO",
  "Watchdog",
  "Permissions",
  "Purpose and toggles",
  "This server: network guard extra addresses",
  "Feedback portal",
  "Weekly summary",
  "Wiki meaning search",
] as const;
export type SettingsSection = (typeof SETTINGS_SECTIONS)[number];

/** Pages of the Settings that are not read here, and why: said in every answer so a reader doesn't take silence for "unset". */
export const NOT_COVERED: Record<string, string> = {
  "Updates, Limits and checks, Email, Devices and privacy, Account, Notifications": "these belong to the whole server or to the owner, not to one company",
  Runner: "the runner's state and token are not saved Settings; the token is never shown",
};

/** An address with no user name, password, query string or fragment: a token is often pasted into one of those. */
export function shownAddress(raw: string): string {
  const s = raw.trim();
  // Only a "scheme://" address is parsed as a URL: "host:5000" would otherwise read as the scheme "host:".
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      return `${u.protocol}//${u.host}${u.pathname === "/" ? "" : u.pathname}`;
    } catch {
      // falls through to the plain cut below
    }
  }
  // An ssh "user@host", a "host:port", or text that is not a URL: cut at the first ? or #, and drop anything before an @.
  const cut = s.split(/[?#]/)[0]!;
  const at = cut.lastIndexOf("@");
  return redact(at >= 0 ? cut.slice(at + 1) : cut);
}

const text = (v: string | null | undefined) => (v === null || v === undefined ? null : redact(v));
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const settingValue = async (db: Db, key: string): Promise<unknown> => (await db.select({ value: settings.value }).from(settings).where(eq(settings.key, key)))[0]?.value;

export type CompanySettings = {
  company: { name: string };
  sections: Record<string, unknown>;
  notCovered: Record<string, string>;
};

/** Every section of one company, or only the named ones. Reads only; the company id is the caller's own. */
export async function readCompanySettings(db: Db, companyId: string, only?: readonly string[]): Promise<CompanySettings | null> {
  const [co] = await db.select().from(companies).where(eq(companies.id, companyId));
  if (!co) return null;
  const want = (name: SettingsSection) => !only?.length || only.some((o) => o.toLowerCase() === name.toLowerCase());
  const agentRows = await db.select({ id: agents.id, name: agents.name, role: agents.role, fundingSourceId: agents.fundingSourceId }).from(agents).where(and(eq(agents.companyId, companyId), isNull(agents.retiredAt)));
  const agentName = new Map(agentRows.map((a) => [a.id, a.name]));
  const out: Record<string, unknown> = {};

  if (want("Funding")) {
    const used = [...new Set(agentRows.map((a) => a.fundingSourceId).filter((x): x is string => !!x))];
    const sources = used.length ? await db.select().from(fundingSources).where(inArray(fundingSources.id, used)).orderBy(asc(fundingSources.name)) : [];
    const projectRows = await db.select().from(projects).where(and(eq(projects.companyId, companyId), isNull(projects.archivedAt))).orderBy(asc(projects.name));
    out["Funding"] = {
      "Funding sources": sources.map((f) => ({
        name: f.name, kind: f.kind, provider: f.provider,
        monthlyGrantDollars: f.monthlyGrantMicros === null ? null : Number(f.monthlyGrantMicros) / 1_000_000,
        credential: setOr(f.secretId),
        fallbackRank: f.fallbackRank, quotaHoldAt: f.quotaHoldAt, quotaOverage: f.quotaOverage,
        usedBy: agentRows.filter((a) => a.fundingSourceId === f.id).map((a) => a.name),
      })),
      "Agents with no funding source": agentRows.filter((a) => !a.fundingSourceId).map((a) => a.name),
      Budgets: projectRows.map((p) => ({
        project: p.name,
        monthlyCapDollars: p.monthlyCapMicros === null ? null : Number(p.monthlyCapMicros) / 1_000_000,
        ticketCostCapDollars: p.ticketCostCapMicros === null ? null : Number(p.ticketCostCapMicros) / 1_000_000,
      })),
      "Disk cap for agents' work (bytes, empty is the server default)": co.diskCapBytes,
    };
  }

  if (want("Secrets")) {
    // The grants this company holds. The value, its hint and its ciphertext are not selected.
    const rows = await db
      .select({ grantId: secretGrants.id, envName: secretGrants.envName, name: secrets.name, kind: secrets.kind, expiresAt: secrets.expiresAt, deployTargetId: secretGrants.deployTargetId })
      .from(secretGrants)
      .innerJoin(secrets, eq(secrets.id, secretGrants.secretId))
      .where(eq(secretGrants.companyId, companyId))
      .orderBy(asc(secretGrants.envName));
    const limited = rows.length ? await db.select().from(secretGrantAgents).where(inArray(secretGrantAgents.grantId, rows.map((r) => r.grantId))) : [];
    out["Secrets"] = rows.map((r) => ({
      name: r.name, kind: r.kind, value: SET, givenAs: r.envName, endsOn: r.expiresAt,
      whoGetsIt: (() => {
        const ids = limited.filter((l) => l.grantId === r.grantId).map((l) => l.agentId);
        return ids.length ? ids.map((i) => agentName.get(i) ?? "a retired agent") : "every agent";
      })(),
      onlyForDeployTarget: r.deployTargetId ? true : false,
    }));
  }

  if (want("Tools and deploys")) {
    const servers = await db.select().from(mcpServers).where(eq(mcpServers.companyId, companyId)).orderBy(asc(mcpServers.name));
    const targets = await db.select().from(deployTargets).where(eq(deployTargets.companyId, companyId)).orderBy(asc(deployTargets.name));
    out["Tools and deploys"] = {
      "Tool servers": servers.map((s) => ({ name: s.name, address: shownAddress(s.url), transport: s.transport, headerName: s.headerName, secret: setOr(s.secretEnv), secretEnvName: s.secretEnv, mayReachPrivateAddress: s.allowPrivate })),
      "Deploy targets": targets.map((t) => ({ name: t.name, kind: t.kind, endpoint: shownAddress(t.endpoint), production: t.isProduction })),
    };
  }

  if (want("Reviews")) {
    const overrides = await db.select({ name: projects.name, reviewPolicy: projects.reviewPolicy }).from(projects).where(and(eq(projects.companyId, companyId), isNull(projects.archivedAt)));
    out["Reviews"] = {
      "Company policy": co.reviewPolicy,
      "Project overrides": overrides.filter((p) => p.reviewPolicy).map((p) => ({ project: p.name, policy: p.reviewPolicy })),
    };
  }

  if (want("Team and CEO")) {
    const approvals = await settingValue(db, `agent_approvals:${companyId}`);
    const retroId = (await settingValue(db, `retro:${companyId}`)) as { agentId?: unknown } | undefined;
    const templates = (await settingValue(db, `git_templates:${companyId}`)) as { commit?: unknown; pr?: unknown } | undefined;
    out["Team and CEO"] = {
      "Standing rules": { text: text(co.standingRules), lastChangedBy: co.standingRulesBy, lastChangedAt: iso(co.standingRulesAt) },
      "What the CEO can do without asking": typeof approvals === "string" ? approvals : "hires (the default)",
      "Asking the CEO for advice": { minutesBeforeItGoesBackToTheOwner: co.adviceTimeoutMinutes },
      Nudges: { mostPerHour: co.nudgesPerHour },
      "Run time limit": { minutes: co.maxRunMinutes },
      // BOS-4466: the merges-waiting brake is no longer read; the work-in-hand limit (owner only) replaces it.
      "Hold new starts": { whileQuickChecksQueued: co.holdStartsQuickChecksQueued, whileCardsNeedYou: co.holdStartsOwnerWaiting },
      "Work in hand limits (set by the owner only)": await readInHandLimits(db),
      "Workflow retros": { agent: typeof retroId?.agentId === "string" ? (agentName.get(retroId.agentId) ?? "an agent that is no longer on the team") : "not chosen (the Product Manager, else the CEO)" },
      "Ticket references": { prefix: co.ticketPrefix },
      "Did it move the goal?": { daysAfterRelease: co.goalCheckDays },
      "Pause this company": { paused: co.paused },
      "Engagements this company agrees to provide wait for the owner": co.ownerApprovesEngagements,
      "Commit and PR templates": { commit: text(typeof templates?.commit === "string" ? templates.commit : null), pr: text(typeof templates?.pr === "string" ? templates.pr : null) },
      "Cleaning up temp files": { allowedWithoutACard: co.autoTempCleanup },
    };
  }

  if (want("Watchdog")) {
    out["Watchdog"] = { settings: co.watchdog, trippedAt: iso(co.watchdogTrippedAt), trippedReason: text(co.watchdogTrippedReason), lastSweepAt: iso(co.watchdogLastSweepAt) };
  }

  if (want("Permissions")) {
    const so = SecondOpinionSettings.safeParse(await settingValue(db, `second-opinion:${companyId}`));
    out["Permissions"] = {
      "Advice on permission cards": co.permissionJudge,
      "Second opinion": so.success
        ? { on: so.data.enabled, address: so.data.baseUrl ? shownAddress(so.data.baseUrl) : null, model: so.data.model || null, key: setOr(so.data.secretId) }
        : { on: false, address: null, model: null, key: NOT_SET },
      "Agent fence": { mode: co.fenceMode, chosenAt: iso(co.fenceModeChosenAt) },
      "Network guard switched off by the owner": { at: iso(co.guardOffChosenAt) },
    };
  }

  if (want("Purpose and toggles")) {
    const toggles: PurposeToggles = togglesOf(co.purposeToggles);
    out["Purpose and toggles"] = {
      Purpose: purposeLabel(co.purpose),
      Toggles: Object.fromEntries(PURPOSE_TOGGLES.map((k) => [k, toggleWords(toggles[k])])),
    };
  }

  if (want("This server: network guard extra addresses")) {
    const rows = await db.select().from(companyNetworkExtras).where(eq(companyNetworkExtras.companyId, companyId)).orderBy(asc(companyNetworkExtras.address));
    out["This server: network guard extra addresses"] = rows.map((r) => ({ address: shownAddress(r.address), note: text(r.note), mayBePrivate: r.allowPrivate }));
  }

  if (want("Feedback portal")) {
    const [f] = await db.select().from(feedbackSettings).where(eq(feedbackSettings.companyId, companyId));
    out["Feedback portal"] = f
      ? {
          portalOn: f.portalEnabled, link: setOr(f.portalToken), title: text(f.portalTitle), demandWeight: f.demandWeight, ceoTriage: f.ceoTriage,
          confirmByEmail: f.confirmByEmail, backLink: f.portalBackUrl ? shownAddress(f.portalBackUrl) : null, atBareAddress: f.portalAtBareAddress,
        }
      : { portalOn: false };
  }

  if (want("Weekly summary")) {
    const w = (await settingValue(db, `weekly_summary:${companyId}`)) as { enabled?: unknown; to?: unknown; lastSentAt?: unknown } | undefined;
    out["Weekly summary"] = { on: w?.enabled === true, emailAddress: setOr(w?.to), lastSentAt: typeof w?.lastSentAt === "string" ? w.lastSentAt : null };
  }

  if (want("Wiki meaning search")) {
    const [w] = await db.select().from(wikiSemanticSettings).where(eq(wikiSemanticSettings.companyId, companyId));
    out["Wiki meaning search"] = w
      ? { on: w.enabled, address: shownAddress(w.baseUrl), model: w.model, key: setOr(w.secretId), alsoOwnerAnswers: w.ownerAnswers, alsoTicketMeaning: w.ticketMeaning }
      : { on: false };
  }

  return { company: { name: co.name }, sections: out, notCovered: NOT_COVERED };
}
