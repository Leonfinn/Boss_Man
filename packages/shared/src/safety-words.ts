// BOS-5076: the Writer's words for the agent fence and the network guard, shared by the cards on Decisions and the
// panels in Settings so the two never say different things. Wiki: engineering/copy/bos-5076-words-for-the-fence-and-network-guard.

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
    runLabel: "Run agents without the fence",
    notWorking: "The agent fence isn't working on this machine",
    lock: "The fence is a lock that keeps each agent to its own files.",
    keepNext: "Choose this if you will update this machine's system or move Boss Man to another machine. After an update, restart the runner so it checks the fence again. Tasks can start once the fence works.",
    stoppedNext: "If you update this machine's system, restart the runner so it checks the fence again. Tasks can start once the fence works.",
    couldThen: (company: string) => `An agent could then ${keyAndLogin(company)}`,
    could: (company: string) => `An agent could ${keyAndLogin(company)}`,
  },
  guard: {
    name: "network guard",
    runLabel: "Run agents without the network guard",
    notWorking: "The network guard isn't working on this machine",
    lock: "The guard keeps agents off your home network.",
    keepNext: "Boss Man keeps checking the guard by itself. Tasks can start once it works.",
    stoppedNext: "Boss Man keeps checking the guard by itself. Tasks can start once it works.",
    couldThen: (_company: string) => `An agent could then ${otherDevices}`,
    could: (_company: string) => `An agent could ${otherDevices}`,
  },
};

export const safetyCheckSaid = (reason: string | null | undefined) => (reason ? `What the check said: ${reason}` : null);

/** The card on Decisions: heading, what waits, what each answer does, and where to change it. */
export function safetyCardQuestion(feature: SafetyFeature, o: { company: string; chatgpt?: boolean; reason?: string | null }): string {
  const w = SAFETY_WORDS[feature];
  return [
    `Agents can't start: ${w.notWorking.charAt(0).toLowerCase()}${w.notWorking.slice(1)}`,
    `${o.company}'s tasks wait until you choose. ${w.lock} You can still chat with the CEO. Choose what to do:`,
    `${SAFETY_KEEP_STOPPED}: no tasks start. ${w.keepNext}`,
    `${w.runLabel}: tasks can start. ${w.couldThen(o.company)}${feature === "fence" && o.chatgpt ? ` ${SAFETY_CHATGPT}` : ""}`,
    `You can change this at any time in Settings → Server and runner → Runner. ${SAFETY_ASK_AGAIN}`,
    safetyCheckSaid(o.reason),
  ]
    .filter(Boolean)
    .join("\n\n");
}
