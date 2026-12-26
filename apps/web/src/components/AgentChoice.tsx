import { useId } from "react";
import type { Agent } from "../api";

/** BOS-4444 (DR-097 section 5.1): the line the owner reads at the moment they choose who gets a key. */
export const EVERY_AGENT_WARNING = "Every agent in this company can use this key from any command or script, and Boss Man cannot see or limit what it does elsewhere. Anything an agent holds can be sent out to the internet, so give a key only to the agents that need it.";

/** "" is nothing chosen yet: the form cannot be saved, and nothing is read as "every agent". */
export type WhoGetsIt = { who: "" | "every" | "some"; agentIds: string[] };

export const NOBODY_CHOSEN: WhoGetsIt = { who: "", agentIds: [] };

/** True once the owner has made a choice that can be saved: every agent, or at least one named agent. */
export const whoIsChosen = (w: WhoGetsIt) => w.who === "every" || (w.who === "some" && w.agentIds.length > 0);

/** The grant fields the server reads for a choice (`everyAgent` or the named agents). */
export const whoBody = (w: WhoGetsIt): { everyAgent: true } | { agentIds: string[] } => (w.who === "every" ? { everyAgent: true } : { agentIds: w.agentIds });

/** The sentence for a saved key: who now gets it. */
export const whoSentence = (w: WhoGetsIt, agents: Pick<Agent, "id" | "name">[], env: string) => {
  if (w.who === "every") return `Every agent gets it as ${env}.`;
  const names = agents.filter((a) => w.agentIds.includes(a.id)).map((a) => a.name);
  return `Only ${names.join(", ")} get${names.length === 1 ? "s" : ""} it as ${env}.`;
};

/**
 * Which agents get a new key. Neither choice is ticked to start with: "Every agent" is something the owner picks, with
 * the consequence beside it, and not what happens when nothing is picked.
 */
export function AgentChoice({ agents, value, onChange, legend = "Which agents get this key" }: { agents: Pick<Agent, "id" | "name">[]; value: WhoGetsIt; onChange: (v: WhoGetsIt) => void; legend?: string }) {
  const name = useId();
  return (
    <fieldset style={{ border: 0, padding: 0, margin: 0, gridColumn: "1 / -1" }}>
      <legend style={{ fontWeight: 600 }}>{legend}</legend>
      <label style={{ display: "block" }}>
        <input type="radio" name={name} required checked={value.who === "every"} onChange={() => onChange({ who: "every", agentIds: [] })} /> Every agent in this company
      </label>
      <p className="muted" style={{ fontSize: 13, margin: "2px 0 6px 24px" }}>
        {EVERY_AGENT_WARNING}
      </p>
      <label style={{ display: "block" }}>
        <input type="radio" name={name} required checked={value.who === "some"} onChange={() => onChange({ who: "some", agentIds: value.agentIds })} /> Only the agents I tick
      </label>
      {value.who === "some" && (
        <div style={{ margin: "2px 0 6px 24px" }}>
          {agents.length === 0 && <span className="muted">This company has no agents yet. Choose every agent, or add agents first.</span>}
          {agents.map((a) => (
            <label key={a.id} style={{ display: "block" }}>
              <input type="checkbox" checked={value.agentIds.includes(a.id)} onChange={(e) => onChange({ who: "some", agentIds: e.target.checked ? [...value.agentIds, a.id] : value.agentIds.filter((id) => id !== a.id) })} /> {a.name}
            </label>
          ))}
          {agents.length > 0 && <span className="muted" style={{ fontSize: 13 }}>{value.agentIds.length === 0 ? "Tick at least one agent." : "An agent you hire later does not get it until you tick them."}</span>}
        </div>
      )}
    </fieldset>
  );
}
