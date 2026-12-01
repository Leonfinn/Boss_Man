// BOS-3268: agents that come in from another tool (Paperclip) still carry that tool's instructions. This is the pure part
// of the answer: which Boss Man role template fits an imported agent, and which lines of its old instructions name the
// old tool. company-import.ts uses both for the preview and the apply, so they agree.
import { AGENT_TEMPLATES } from "@boss-man/shared";

/** The owner's choice that leaves an agent's instructions exactly as imported. */
export const KEEP_AS_IS = "keep";

/** Lines that only work in the old tool: its API, its heartbeat, its skill, its /paperclip paths. */
const OLD_TOOL = /\bpaperclip\b|\bheartbeats?\b|\/api\/(issues|agents|companies)\b/i;

/** Up to `max` trimmed lines of the instructions that name the old tool, each cut to 160 characters. */
export function oldToolLines(instructions: string | null | undefined, max = 12): string[] {
  const out: string[] = [];
  for (const raw of (instructions ?? "").split("\n")) {
    const line = raw.trim();
    if (line && OLD_TOOL.test(line)) out.push(line.length > 160 ? `${line.slice(0, 157)}...` : line);
    if (out.length >= max) break;
  }
  return out;
}

// First match wins, so the more specific words come first.
const BY_TITLE: Array<[RegExp, string]> = [
  [/security/i, "security-reviewer"],
  [/adversar/i, "adversarial-reviewer"],
  [/scrum/i, "scrum-master"],
  [/release/i, "release-manager"],
  [/devops|infra|sre|platform/i, "senior-infra"],
  [/senior|staff|principal|architect|tech lead/i, "senior-dev"],
  [/product|\bpm\b/i, "product-manager"],
  [/\bqa\b|quality|tester|\btest/i, "qa"],
  [/design|\bux\b|\bui\b/i, "designer"],
  [/writer|content|copy|docs|documentation/i, "writer"],
  [/research|analyst|scientist/i, "researcher"],
  [/data|analytics/i, "data-analytics"],
  [/support|customer/i, "support"],
  [/assistant|secretary|\bpa\b/i, "assistant"],
  [/engineer|developer|\bdev\b|programmer|coder/i, "engineer"],
];

/** The template id that fits an imported worker, from the role the old tool gave it, then its title and name. Null: none fits, or it is the CEO. */
export function suggestTemplate(a: { role: string; title?: string | null; name: string; template?: string | null }): string | null {
  if (a.role === "ceo") return null;
  const known = (id: string | null | undefined) => (id && AGENT_TEMPLATES.some((t) => t.id === id) ? id : null);
  const fromRole = known(a.template);
  if (fromRole) return fromRole;
  for (const text of [a.title ?? "", a.name]) {
    const hit = BY_TITLE.find(([re]) => re.test(text));
    if (hit) return hit[1];
  }
  return null;
}

/** The templates an imported worker can be set to, for the preview's choice list. */
export const templateChoices = () => AGENT_TEMPLATES.map((t) => ({ id: t.id, title: t.title }));

/**
 * What an imported agent ends up with. `choice` is the owner's pick for it ("keep", or a template id); with no pick the
 * suggestion is taken. A pick that isn't a template id counts as no pick.
 */
export function resolveChoice(a: { role: string; title?: string | null; name: string; template?: string | null }, choice: string | undefined): { templateId: string | null } {
  if (choice === KEEP_AS_IS) return { templateId: null };
  if (choice && AGENT_TEMPLATES.some((t) => t.id === choice)) return { templateId: choice };
  return { templateId: suggestTemplate(a) };
}

export const templateInstructions = (id: string) => AGENT_TEMPLATES.find((t) => t.id === id)?.instructions ?? null;

/** Title and body of the CEO's ticket for an agent kept as is. */
export function rewriteTicket(agentName: string, lines: string[]) {
  return {
    title: `Rewrite ${agentName}'s instructions for Boss Man`,
    body: [
      `${agentName} was imported from another tool and its instructions came across word for word. Rewrite them to work in Boss Man: use Boss Man's own tools and tickets, not the old tool's API, heartbeats or skills.`,
      lines.length ? `Lines that name the old tool:\n${lines.map((l) => `- ${l}`).join("\n")}` : "No line names the old tool outright, so read the instructions through for other things that won't work here.",
      "The agent stays paused: the owner unpauses and funds it.",
    ].join("\n\n"),
  };
}
