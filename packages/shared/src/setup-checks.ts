/** How the setup wizard's real token tests ended. `not_tested` means the test could not run (runner offline, Claude Code missing, git host unreachable), so the token is neither called good nor bad. */
export type TokenCheckStatus = "passed" | "refused" | "read_only" | "not_tested";

/** Why a Claude setup-token test ended as it did (BOS-5087). `refused` means Claude itself refused the sign-in. */
export type ClaudeCheckReason = "refused" | "runner_offline" | "claude_missing" | "timeout" | "allowance" | "restarted" | "runner_old" | "other" | "no_token";

/** Why a git-token test ended as it did (BOS-5087). */
export type GitCheckReason = "unauthorized" | "forbidden" | "not_found" | "read_only" | "unreachable" | "host_fault" | "rate_limited" | "no_host" | "no_token" | "actions_refused" | "no_answer";

/** What the setup wizard shows for a saved token's last real test. `message` is the plain result; `detail` is the raw error, shown last. */
export type TokenCheckView = {
  status: TokenCheckStatus;
  message: string;
  reason?: ClaudeCheckReason | GitCheckReason;
  detail?: string;
  host?: "github" | "gitea";
  repo?: string;
  retryAt?: string;
  actionsRefused?: boolean;
};
