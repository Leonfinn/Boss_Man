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

/** Said on the Extra addresses panel while the guard is off or a runner reports it cannot load it. */
export const ADDRESS_WHILE_GUARD_OPEN =
  "While the network guard is off or a runner cannot load it, an address added here changes nothing, because everything is already open.";

/** Said on the Every agent / Only … line of each key under Settings → Secrets, and in the guides. */
export const KEY_ACCESS_LINE =
  "The agents it goes to can use it from any command or script, and Boss Man cannot see or limit what it does on the other machine. Anything an agent holds can be sent out to the internet by a command, so a key should go only to the agents that need it.";

/** Said next to the choice to run agents without the network guard, and on its owner card. */
export const GUARD_OFF_LINE =
  "With this on, every agent of every company on this runner can reach every machine on your home network with any key it holds, and no card will ask.";

/** What the fence being Off means (BOS-373, BOS-940): said wherever the owner chooses Off, in the guides and the built-in rules. */
export const FENCE_OFF_CONSEQUENCE =
  "With the fence Off, agents can read the runner's key and this company's git login, and can read other agents' keys.";

/** What Off means for isolation between runs (BOS-555), said plainly so Off never looks safe. */
export const FENCE_OFF_ISOLATION =
  "Agent runs are not isolated: one run can read another run's memory and other agents' keys, and can read the runner's key and this company's git login.";

/** What "No route to host" means on a guarded runner (DR-097 section 2.2). */
export const NO_ROUTE_TO_HOST =
  "On a guarded runner, No route to host on a private address means the guard refused it.";

/** How an agent asks for an address: name the port and what a connection to it allows. */
export const ASK_FOR_ADDRESS =
  "Ask for an address on a decision card naming the port and what a connection to it allows (ssh opens what it reaches).";

/** The one line added to the built-in rules every agent reads. */
export const GUARD_REFUSAL_RULE = `- ${NO_ROUTE_TO_HOST} ${ASK_FOR_ADDRESS}`;

/** Said where a tool server has a private address, in Settings → Tools and the tool-server guide (DR-097 section 2.5). */
export const TOOL_SERVER_PRIVATE_WARNING =
  "The network guard does not limit what a tool server at a private address reaches: the server fetches from its own place on the network. Boss Man checks only the address text in a tool call, not where a name or a redirect really goes.";

/** Said on Settings → Funding for a Google AI plan and in the agents-and-models guide (DR-098). */
export const GOOGLE_SIGNIN_COPY_READ =
  "Commands in a Google run can read the run's copy of the Google sign-in. Each Google run gets its own copy, deleted when the run ends.";
