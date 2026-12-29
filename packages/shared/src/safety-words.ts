// BOS-5076: the Writer's words for the agent fence and the network guard, shared by the cards on Decisions and the
// panels in Settings so the two never say different things. Wiki: engineering/copy/bos-5076-words-for-the-fence-and-network-guard.
import { GUARD_OFF_LINE } from "./permission-words.mjs";

export type SafetyFeature = "fence" | "guard";

export const SAFETY_KEEP_STOPPED = "Keep agents stopped";
export const SAFETY_STOP = "Stop agents";
export const SAFETY_ASK_AGAIN = "If this machine's system or Docker is updated, Boss Man may stop agents and ask again.";
export const SAFETY_CHATGPT = "Without the fence you are signed out of ChatGPT. Your next chat with the CEO does this too.";

const keyAndLogin = (company: string) => `read the key this runner uses, ${company}'s git login, and other agents' work and keys while they run.`;
const otherDevices = "reach other devices on your network, such as a router or storage box.";

export const SAFETY_WORDS = {
  fence: {
    name: "fence",
    short: "fence",
    runLabel: "Run agents without the fence",
    notWorking: "The agent fence isn't working on this machine",
    lock: "The fence is a lock that keeps each agent to its own files.",
    keepNext: "Choose this if you will update this machine's system or move Boss Man to another machine. After an update, restart the runner so it checks the fence again. Tasks can start once the fence works.",
    stoppedNext: "If you update this machine's system, restart the runner so it checks the fence again. Tasks can start once the fence works.",
    couldThen: (company: string) => `An agent could then ${keyAndLogin(company)}`,
    could: (company: string) => `An agent could ${keyAndLogin(company)}`,
    // "If", because a card's text is saved when raised and the other protection can change after.
    cardOther: "If the network guard, which keeps agents off your home network, isn't working either, tasks start only if you choose to run without both.",
  },
  guard: {
    name: "network guard",
    short: "guard",
    runLabel: "Run agents without the network guard",
    notWorking: "The network guard isn't working on this machine",
    lock: "The guard keeps agents off your home network.",
    keepNext: "Boss Man keeps checking the guard by itself. Tasks can start once it works.",
    stoppedNext: "Boss Man keeps checking the guard by itself. Tasks can start once it works.",
    couldThen: (_company: string) => `An agent could then ${otherDevices} ${GUARD_OFF_LINE}`,
    could: (_company: string) => `An agent could ${otherDevices} ${GUARD_OFF_LINE}`,
    cardOther: "If the agent fence, the lock that keeps each agent to its own files, isn't working either, tasks start only if you choose to run without both.",
  },
};

export const safetyCheckSaid = (reason: string | null | undefined) => (reason ? `What the check said: ${reason}` : null);

export type SafetyState = { proven: boolean; runWithout: boolean; keptStopped: boolean };
export type SafetyPanel = {
  heading: string;
  paragraphs: Array<{ lead?: string; text?: string }>;
  buttons: Array<{ label: string; run: boolean; recommended?: boolean }>;
};

const otherFeature = (f: SafetyFeature): SafetyFeature => (f === "fence" ? "guard" : "fence");
const stopsAgents = (s: SafetyState) => !s.proven && !s.runWithout;

/** One panel in Settings: the one state this protection is in, or null once it works. */
export function safetyPanel(feature: SafetyFeature, o: { company: string; states: Record<SafetyFeature, SafetyState>; chatgpt?: boolean; reason?: string | null }): SafetyPanel | null {
  const w = SAFETY_WORDS[feature];
  const state = o.states[feature];
  if (state.proven) return null;
  const other = SAFETY_WORDS[otherFeature(feature)];
  const otherState = o.states[otherFeature(feature)];
  const chatgpt = feature === "fence" && o.chatgpt ? ` ${SAFETY_CHATGPT}` : "";
  const said = safetyCheckSaid(o.reason);
  const reason = feature === "guard" && said ? [{ text: said }] : [];
  const neitherLead = otherState.runWithout
    ? `You already chose to run without the ${other.name}. If you run without the ${w.name} too, agents have neither protection.`
    : `The ${other.name} isn't working either. Tasks start only if you choose to run without both.`;
  const neither = otherState.proven ? [] : [{ lead: neitherLead }];
  const run = { label: w.runLabel, run: true };

  if (state.runWithout && stopsAgents(otherState)) {
    return {
      heading: `You chose to run without the ${w.name}`,
      paragraphs: [
        { lead: `Agents are still stopped, because the ${other.name} isn't working.`, text: `Choose what to do about it in the ${other.name}'s panel on this page.` },
        { text: `${w.notWorking}. Once agents start, ${w.could(o.company).replace(/^An /, "an ")}` },
        { lead: "If you keep agents stopped:", text: `no tasks start until the ${w.short} works or you change this.` },
        { text: SAFETY_ASK_AGAIN },
        ...reason,
      ],
      buttons: [{ label: SAFETY_KEEP_STOPPED, run: false }],
    };
  }
  if (state.runWithout) {
    return {
      heading: `Agents run without the ${w.name}, as you chose`,
      paragraphs: [
        { text: `${w.notWorking}. ${w.could(o.company)}` },
        { lead: "If you stop agents:", text: `no new tasks start until the ${w.short} works or you change this. Tasks already running carry on until they finish.` },
        { text: SAFETY_ASK_AGAIN },
        ...reason,
      ],
      buttons: [{ label: SAFETY_STOP, run: false }],
    };
  }
  if (state.keptStopped) {
    return {
      heading: "Agents are stopped, as you chose",
      paragraphs: [
        { text: `${w.notWorking}, so no tasks start. You can still chat with the CEO. ${w.stoppedNext}` },
        { lead: "To start tasks now:", text: `you can ${w.runLabel.charAt(0).toLowerCase()}${w.runLabel.slice(1)}. ${w.couldThen(o.company)}${chatgpt}` },
        ...neither,
        ...reason,
      ],
      buttons: [run],
    };
  }
  return {
    heading: `${w.notWorking}, so agents are stopped`,
    paragraphs: [
      { text: `${w.lock} You can still chat with the CEO. Choose what to do:` },
      { lead: `${SAFETY_KEEP_STOPPED}:`, text: `no tasks start. ${w.keepNext}` },
      { lead: `${w.runLabel}:`, text: `tasks can start. ${w.couldThen(o.company)}${chatgpt}` },
      ...neither,
      { text: `You can change this here at any time. ${SAFETY_ASK_AGAIN}` },
      ...reason,
    ],
    buttons: [{ label: SAFETY_KEEP_STOPPED, run: false, recommended: true }, run],
  };
}

/** What the panel says after a button is pressed. */
export function safetySaved(feature: SafetyFeature, run: boolean, states: Record<SafetyFeature, SafetyState>): string {
  if (!run) return "Saved. No new tasks start.";
  const other = otherFeature(feature);
  return stopsAgents(states[other]) ? `Saved. Agents are still stopped, because the ${SAFETY_WORDS[other].name} isn't working.` : "Saved. Tasks can start.";
}

/** The card on Decisions: heading, what waits, what each answer does, and where to change it. */
export function safetyCardQuestion(feature: SafetyFeature, o: { company: string; chatgpt?: boolean; reason?: string | null }): string {
  const w = SAFETY_WORDS[feature];
  return [
    `Agents can't start: ${w.notWorking.charAt(0).toLowerCase()}${w.notWorking.slice(1)}`,
    `${o.company}'s tasks wait until you choose. ${w.lock} You can still chat with the CEO. Choose what to do:`,
    `${SAFETY_KEEP_STOPPED}: no tasks start. ${w.keepNext}`,
    `${w.runLabel}: tasks can start. ${w.couldThen(o.company)}${feature === "fence" && o.chatgpt ? ` ${SAFETY_CHATGPT}` : ""}`,
    w.cardOther,
    `You can change this at any time in Settings → Server and runner → Runner. ${SAFETY_ASK_AGAIN}`,
    safetyCheckSaid(o.reason),
  ]
    .filter(Boolean)
    .join("\n\n");
}
