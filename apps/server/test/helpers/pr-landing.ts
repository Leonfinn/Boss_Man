// BOS-1503: since legacy check mode went, a merge with checks is a queued job, except a pull-request landing, which still
// runs the project's checks on the branch through the in-process gate (unqueuedChecks: separate commands, killed-check and
// lock-wait retries, the gate's own slot limit). Gate tests of that logic land by pull request on this fake Gitea.
// The fuller fake, with branches, commit lists and refused merges, is pull-requests.test.ts's own.

export const GITEA = "http://192.168.1.50:3003";

/** A fake Gitea that opens pull request 7 for any branch and merges it as `mergeCommit`. */
export function fakeGitea(mergeCommit = "c".repeat(40)): typeof globalThis.fetch {
  const json = (status: number, body?: unknown) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const pr = { number: 7, html_url: `${GITEA}/leon/customer-app/pulls/7`, state: "open", merged: false, merge_commit_sha: null as string | null };
  let opened = false;
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const base = `${GITEA}/api/v1/repos/leon/customer-app/pulls`;
    if (url === `${GITEA}/api/v1/version`) return json(200, { version: "28.0.0" });
    if (method === "GET" && url.startsWith(`${base}/main/`)) return opened ? json(200, pr) : json(404, { message: "not found" });
    if (method === "POST" && url === base) return (opened = true), json(201, pr);
    if (method === "POST" && url === `${base}/7/merge`) return Object.assign(pr, { state: "closed", merged: true, merge_commit_sha: mergeCommit }), json(200);
    if (method === "GET" && url === `${base}/7`) return json(200, pr);
    if (method === "GET" && /\/commits\/[0-9a-f]+\/status$/.test(url)) return json(200, { state: "pending", statuses: [] });
    return json(404, { message: `no fake for ${method} ${url}` });
  }) as typeof globalThis.fetch;
}

type Req = (method: "POST" | "PATCH", url: string, payload?: unknown) => Promise<{ json(): unknown }>;

/** Points the project at the fake Gitea, landing by pull request, with a git token the company may use. */
export async function landByPullRequest(req: Req, projectId: string, companyId: string): Promise<void> {
  await req("PATCH", `/api/projects/${projectId}`, { repoUrl: `${GITEA}/leon/customer-app.git`, landing: "pull_request" });
  const { secret } = (await req("POST", "/api/secrets", { name: "Gitea", kind: "generic", value: "gitea-token-value" })).json() as { secret: { id: string } };
  await req("POST", `/api/secrets/${secret.id}/grants`, { companyId, envName: "GIT_TOKEN" });
}

/** The runner's answer to workspace.push: the ticket's branch pushed at `head`. */
export const pushed = (ticketId: string, head: string) => ({ status: "pushed", branch: `bossman/${ticketId}`, commit: head });
