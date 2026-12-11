// Entry for wiki-search-layout.test.ts: mounts the real Wiki page against a stubbed fetch whose
// search rows are already ranked (the server does the ranking; this checks the list the page shows).
import { createRoot } from "react-dom/client";
import { Wiki } from "../../src/pages/Wiki";

const now = new Date("2026-12-08T09:00:00.000Z").toISOString();
// A folder full of pages that share the owner's words ("guide", "boss", "man"), so the exact page is
// far down in folder order but first in the ranked search, as the server now sends it.
const noise = [
  ["ceo", "CEO notes", "The boss man runs the company."],
  ["Design", "Design guide", "A guide for the man who designs."],
  ["engineering/Architecture", "Architecture guide", "How the boss man's code is laid out."],
  ["Decisions", "Decision guide", "A guide to decisions the boss man makes."],
  ["Research", "Research guide", "A guide for the boss man's research."],
  ["engineering", "Engineering boss", "The man behind the guide."],
  ["product", "Product guide", "A guide for the product boss."],
  ["qa", "QA guide for the boss man", "Testing, the man's way."],
  ["support", "Support guide", "The boss man's support guide."],
  ["ops", "Ops guide", "Operations for the boss man."],
  ["engineering/Architecture/old", "Old guide", "An old guide about the boss man."],
  ["more", "More notes", "More on the boss man."],
] as const;
const noiseRows = noise.map(([folder, title, body], i) => ({
  id: `n${i}`,
  slug: `${folder.toLowerCase().replace(/[^a-z]+/g, "-")}-${i}`,
  folder,
  title,
  ticketId: null,
  updatedAt: now,
  updatedBy: "Ada",
  snippet: body,
}));
// The exact page: what the server now puts first when its title is typed.
const exact = {
  id: "exact",
  slug: "engineering/guide-list-boss-man-in-3-places",
  folder: "engineering/Guides",
  title: "Guide: list boss man in 3 places",
  ticketId: null,
  updatedAt: now,
  updatedBy: "Ada",
  snippet: "…the three places to list boss man, with the exact wording to paste…",
};

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
// Routed by path (and query), longest key wins, so a request this fixture did not plan for fails by name
// ("no stub for GET …") instead of getting a wrong-shaped answer that only breaks on a slower machine
// (BOS-2451). This mirrors stub-fetch.ts; urlStub itself imports vitest, which can't run inside this bundle.
const routes: Record<string, () => Response> = {
  "/api/companies/c1/wiki-semantic": () => json({ enabled: false, baseUrl: "", model: "", dims: 768, secretId: null }),
  "/api/secrets": () => json([]),
  "/api/companies/c1/wiki?q=*": () => json([exact, ...noiseRows]),
  "/api/companies/c1/wiki": () => json([exact, ...noiseRows]),
  "/api/companies/c1/wiki/*": () => json({ ...exact, body: "The three places.", revisions: [], tickets: [] }),
};
const misses: string[] = [];
const answer = (url: string): Response => {
  const u = new URL(url, "http://stub.invalid");
  const target = u.pathname + u.search;
  let best: string | undefined;
  for (const key of Object.keys(routes)) {
    const hit = key.endsWith("*") ? target.startsWith(key.slice(0, -1)) : key.includes("?") ? target === key : u.pathname === key;
    if (hit && (best === undefined || key.length > best.length)) best = key;
  }
  if (best === undefined) {
    misses.push(`GET ${target}`);
    throw new Error(`no stub for GET ${target}`);
  }
  return routes[best]!();
};
window.fetch = (async (url: string) => answer(String(url))) as typeof fetch;
// Exposed so the render test can report any request this fixture did not answer.
(window as unknown as { __wikiStubMisses: () => string[] }).__wikiStubMisses = () => misses.splice(0);

const company = { id: "c1", name: "Boss Man Co", mission: null, paused: false, agents: [] };
createRoot(document.getElementById("root")!).render(<Wiki companies={[company]} companyId="c1" slug={undefined} go={() => {}} />);
