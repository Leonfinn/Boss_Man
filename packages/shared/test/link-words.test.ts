// BOS-4167: plain-text places show a wiki page's title, never the Markdown address or company id.
import { describe, expect, it } from "vitest";
import { linkWords } from "../src/link-words.js";

describe("linkWords", () => {
  it("reduces a Markdown page link to its title", () => {
    expect(linkWords("The report: [Where the 253 GB goes](#/wiki/c1/engineering/bos-3455-where-the-253-gb-goes).")).toBe("The report: Where the 253 GB goes.");
  });

  it("keeps balanced brackets in a link title and reduces a bare [[page]] name", () => {
    expect(linkWords("The report: [The recommendation [draft]](#/wiki/c1/reports/draft).")).toBe("The report: The recommendation [draft].");
    expect(linkWords("See [[engineering/architecture/plans#Plan]].")).toBe("See engineering/architecture/plans#Plan.");
  });

  it("leaves plain text and ticket references alone", () => {
    expect(linkWords("BOS-3455 is done.")).toBe("BOS-3455 is done.");
  });

  it("keeps an ordinary web link's address, reducing only in-app routes and ticket images", () => {
    expect(linkWords("See [the docs](https://example.com/docs) and [the report](#/wiki/c1/reports/x).")).toBe(
      "See [the docs](https://example.com/docs) and the report.",
    );
    expect(linkWords("![shot](/api/ticket-images/abc) and [file](/api/ticket-images/def)")).toBe("shot and file");
  });

  it("leaves shell double brackets, including inside inline code and fenced blocks", () => {
    const lines = ["if [[ -f /etc/app.env ]]; then", "[[ $x == 1 ]]", "grep '[[:space:]]'"];
    for (const line of lines) {
      expect(linkWords(line), line).toBe(line);
      expect(linkWords(`Run \`${line}\` now.`), line).toBe(`Run \`${line}\` now.`);
      expect(linkWords("```sh\n" + line + "\n```"), line).toBe("```sh\n" + line + "\n```");
    }
  });
});
