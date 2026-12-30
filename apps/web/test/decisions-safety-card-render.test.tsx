// BOS-5076: the fence and network guard cards show what every answer does before it is pressed, with nothing folded away.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { safetyCardQuestion, SAFETY_KEEP_STOPPED, SAFETY_WORDS } from "@boss-man/shared";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import type { Company, Decision } from "../src/api";
import { Decisions } from "../src/pages/Decisions";
import { launch } from "./real-page";

const css = readFileSync(fileURLToPath(new URL("../src/styles.css", import.meta.url)), "utf8");
const browser = await launch();
afterAll(async () => {
  await browser?.close();
});

const company: Company = { id: "c1", name: "App Co", mission: null, paused: false, agents: [] };
const card = (feature: "fence" | "guard", question: string): Decision => ({
  id: "d1",
  companyId: "c1",
  kind: "question",
  question,
  options: [SAFETY_KEEP_STOPPED, SAFETY_WORDS[feature].runLabel],
  recommendedOption: SAFETY_KEEP_STOPPED,
  tier: "owner",
  createdAt: new Date().toISOString(),
  companyName: "App Co",
  agentName: null,
  blocks: [],
  score: 0,
  parts: { blocking: 0, urgency: 0, age: 0, liveRun: 0 },
  reasons: [],
  ageReason: "",
  dueDate: null,
  context: { type: `${feature}_unavailable` },
});

const cards = {
  "fence card": card("fence", safetyCardQuestion("fence", { company: "App Co", chatgpt: true })),
  "guard card with the check's reason": card("guard", safetyCardQuestion("guard", { company: "App Co", reason: "connected to the gateway." })),
  "guard card stopped working (BOS-5083)": card("guard", safetyCardQuestion("guard", { company: "App Co", reason: "connected to the gateway.", askReason: "stopped_working" })),
};

const page = (d: Decision) =>
  `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main">${renderToStaticMarkup(<Decisions decisions={[d]} companies={[company]} loaded agentsWorking={0} onAnswered={() => undefined} />)}</main></body></html>`;

describe.skipIf(!browser)("BOS-5076 safety cards on Decisions", () => {
  for (const [name, d] of Object.entries(cards)) {
    for (const width of [390, 1280]) {
      it(`${name} at ${width}: the short heading, then every paragraph in full`, async () => {
        const tab = await browser!.newPage({ viewport: { width, height: 900 }, hasTouch: width < 500, isMobile: width < 500 });
        try {
          await tab.setContent(page(d), { waitUntil: "load" });
          const got: { heading: string; shown: string; overflow: number } = await tab.evaluate(() => {
            const li = document.querySelector("li.decision") as HTMLElement;
            return { heading: li.querySelector("h2")!.innerText, shown: li.innerText, overflow: document.documentElement.scrollWidth - window.innerWidth };
          });
          const [heading, ...rest] = d.question.split("\n\n");
          expect(got.heading).toBe(heading);
          for (const paragraph of rest) expect(got.shown).toContain(paragraph);
          expect(got.shown).not.toContain("Show all");
          expect(got.overflow).toBeLessThanOrEqual(0);
        } finally {
          await tab.close();
        }
      });
    }
  }
});
