export const ADDRESS_OPEN_ALLOWS: string;
export const ADDRESS_SSH_ALLOWS: string;
export const ADDRESS_WHILE_GUARD_OPEN: string;
export const ADDRESS_GUARD_UNPROVEN: string;
export const KEY_ACCESS_LINE: string;
export const KEY_RUNNER_ONLY_LINE: string;
export const KEY_SERVER_ONLY_LINE: string;
export const KEY_TOOL_SERVER_LINE: string;
/** Who can use a granted key: agents' commands, the runner's own git, the server, or a tool server's connection. */
export type KeyAccess = "commands" | "runner" | "server" | "toolServer";
export const KEY_ACCESS_LINES: Record<KeyAccess, string>;
export const GUARD_OFF_LINE: string;
export const FENCE_OFF_CONSEQUENCE: string;
export const FENCE_OFF_ISOLATION: string;
export const NO_ROUTE_TO_HOST: string;
export const ASK_FOR_ADDRESS: string;
export const GUARD_REFUSAL_RULE: string;
export const TOOL_SERVER_PRIVATE_WARNING: string;
export const GOOGLE_SIGNIN_COPY_READ: string;
