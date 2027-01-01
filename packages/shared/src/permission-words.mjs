// Plain words about what protects another machine (BOS-4438, DR-097 sections 5.1, 7 and 9). Written once here and
// used by the screens, the guides and the agents' built-in rules, so every place that shows a sentence says the same
// thing. Plain JavaScript with no imports on purpose: the web app, the server and the site's guide build all import
// this file.

/** What opening one address for a company allows (Extra addresses panel and the guides). */
export const ADDRESS_OPEN_ALLOWS =
  "Opening an address lets every agent of that company reach that port from any command or script, with no further question.";

/** The extra reach of an ssh port: port forwarding and a SOCKS proxy (DR-097 sections 5.1, 7 and 9). */
export const ADDRESS_SSH_ALLOWS =
  "For an ssh port (22), a login there also lets an agent reach whatever that machine can reach (ssh port forwarding, a SOCKS proxy), unless the key is limited on that machine.";

/** Said on the Extra addresses panel while the guard is turned off for every runner (BOSSMAN_NETGUARD=off). */
export const ADDRESS_WHILE_GUARD_OPEN =
  "While the network guard is off, an address added for a company changes nothing, because everything is already open.";

/**
 * Said on the Extra addresses panel for a company whose runner reports its guard as "absent". That report also covers a check
 * that timed out or could not run, so the sentence says what follows without the guard, not that the guard is surely missing.
 */
export const ADDRESS_GUARD_UNPROVEN =
  "While a company's runner has not proven its network guard, treat everything as open: without the guard, an address added for that company changes nothing, because everything is already open.";

/** Said under each key that agents' commands can use (Settings → Secrets), where the owner chooses who gets a new key, and in the guides. */
export const KEY_ACCESS_LINE =
  "The agents it goes to can use it from any command or script, and Boss Man cannot see or limit what it does on the other machine. Anything an agent holds can be sent out to the internet by a command, so a key should go only to the agents that need it.";

/** Said under a git, code-host or package login (isDaemonOnlySecret): the runner's own git uses it, no agent run gets it. */
export const KEY_RUNNER_ONLY_LINE =
  "Boss Man keeps a git, code-host or package login in the runner and gives it to no agent and no command. With the agent fence Off, an agent could still read it.";

/** Said under the GitHub watcher's token, which only the server reads. */
export const KEY_SERVER_ONLY_LINE = "Only the Boss Man server uses the GitHub watcher token: no agent run gets it.";

/**
 * Said under a key a tool server signs in with (BOS-4439). A Google run's tool list is a file; since BOS-4549 the fence keeps the
 * run's commands and file tools from it, but for a file swapped for a link at the right moment.
 */
export const KEY_TOOL_SERVER_LINE =
  "Boss Man gives a tool server's login to the agent's connection to that server, not to the agent's commands. An agent on a Google model that tried on purpose might still find a way to read it, and with the agent fence Off any agent could.";

/** The line for each kind of key the server reports on a grant (its `access`). */
export const KEY_ACCESS_LINES = {
  commands: KEY_ACCESS_LINE,
  runner: KEY_RUNNER_ONLY_LINE,
  server: KEY_SERVER_ONLY_LINE,
  toolServer: KEY_TOOL_SERVER_LINE,
};

/** Said next to the choice to run agents without the network guard, and on its owner card. */
export const GUARD_OFF_LINE =
  "If agents run without the network guard, every agent of every company on this runner can reach every machine on your home network with any key it holds, and no card will ask.";

/** What the fence being Off means (BOS-373, BOS-940): said wherever the owner chooses Off, in the guides and the built-in rules. */
export const FENCE_OFF_CONSEQUENCE =
  "With the fence Off, agents can read the runner's key and this company's git login, and can read other agents' keys.";

/** What Off means for isolation between runs (BOS-555). Always shown with FENCE_OFF_CONSEQUENCE, so it doesn't repeat the keys. */
export const FENCE_OFF_ISOLATION = "Agent runs are not isolated from each other: one run can read another run's memory.";

/**
 * What "No route to host" means (DR-097 section 2.2): the guard's refusal, or, for an address that is open (added for the company,
 * or no guard), a machine that is off or gone. Short, because every run reads it (built-in-rules.test.ts limits the length).
 */
export const NO_ROUTE_TO_HOST =
  "When the network guard is on, it immediately refuses private connections outside its allowed addresses. A refusal can appear as ‘No route to host’. An allowed host can also be unreachable.";

/** How an agent asks for an address: name the port and what a connection to it allows. */
export const ASK_FOR_ADDRESS =
  "To request access, raise a decision card with the host, the port and what the connection would let you reach. If it’s SSH, include what you could reach through that machine.";

/** The one line added to the built-in rules every agent reads. */
export const GUARD_REFUSAL_RULE = `- ${NO_ROUTE_TO_HOST} ${ASK_FOR_ADDRESS}`;

/** Said where a tool server has a private address, in Settings → Tools and the tool-server guide (DR-097 section 2.5). */
export const TOOL_SERVER_PRIVATE_WARNING =
  "The network guard does not limit what a tool server at a private address reaches: the server fetches from its own place on the network. Boss Man checks only the address text in a tool call, not where a name or a redirect really goes.";

/** Said on Settings → Funding for a Google AI plan and in the agents-and-models guide (DR-098; what the fence keeps back: BOS-4549). */
export const GOOGLE_SIGNIN_COPY_READ =
  "Each Google run gets its own copy of the Google sign-in, deleted when the run ends. With the agent fence on, Boss Man keeps the agent's commands and file tools away from that copy, though an agent that tried on purpose might still find a way. With the fence Off, or on a machine that can't fence, commands in a Google run can read it, and it could then be used from elsewhere.";
