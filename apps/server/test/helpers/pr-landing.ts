// BOS-1503: since legacy check mode went, a merge with checks is a queued job, except a pull-request landing, which still
// runs the project's checks on the branch through the in-process gate (unqueuedChecks: separate commands, killed-check and
// lock-wait retries, the gate's own slot limit). Gate tests of that logic land by pull request on this fake Gitea.
// The fuller fake, with branches, commit lists and refused merges, is pull-requests.test.ts's own.

export const GITEA = "http://192.168.1.50:3003";

/** A fake Gitea that opens one pull request per branch (numbered from 7) and merges each as `mergeCommit`. */
export function fakeGitea(mergeCommit = "c".repeat(40)): typeof globalThis.fetch {
  const json = (status: number, body?: unknown) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  type Pull = { number: number; html_url: string; state: string; merged: boolean; merge_commit_sha: string | null };
  const byBranch = new Map<string, Pull>();
  const byNumber = new Map<number, Pull>();
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const base = `${GITEA}/api/v1/repos/leon/customer-app/pulls`;
    if (url === `${GITEA}/api/v1/version`) return json(200, { version: "28.0.0" });
    if (method === "GET" && url.startsWith(`${base}/main/`)) {
      const pr = byBranch.get(decodeURIComponent(url.slice(`${base}/main/`.length)));
      return pr ? json(200, pr) : json(404, { message: "not found" });
    }
    if (method === "POST" && url === base) {
      const head = (JSON.parse(String(init?.body ?? "{}")) as { head?: string }).head ?? "";
      const n = 7 + byNumber.size;
      const pr = byBranch.get(head) ?? { number: n, html_url: `${GITEA}/leon/customer-app/pulls/${n}`, state: "open", merged: false, merge_commit_sha: null };
      byBranch.set(head, pr);
      byNumber.set(pr.number, pr);
      return json(201, pr);
    }
    const merge = /^\/(\d+)\/merge$/.exec(url.slice(base.length));
    if (method === "POST" && merge) {
      const pr = byNumber.get(Number(merge[1]));
      return pr ? (Object.assign(pr, { state: "closed", merged: true, merge_commit_sha: mergeCommit }), json(200)) : json(404, { message: "no such pull request" });
    }
    // With several pull requests open the gate reads each one's commits (BOS-130's carried work); none are shared here.
    const one = /^\/(\d+)(\/commits)?(\?.*)?$/.exec(url.slice(base.length));
    if (method === "GET" && one) {
      const pr = byNumber.get(Number(one[1]));
      return pr ? json(200, one[2] ? [] : pr) : json(404, { message: "no such pull request" });
    }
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
