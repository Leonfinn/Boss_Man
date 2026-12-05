// BOS-3616: a SKILL.md whose description is a YAML block scalar (">" folded, "|" literal) shows its text,
// never the bare ">" or "|", in every shape a real skill uses.
import { describe, expect, it } from "vitest";
import { parseSkillMd } from "../src/services/skills.js";

const md = (front: string, body = "# Steps\n\nDo it.\n") => `---\n${front}\n---\n${body}`;

describe("SKILL.md frontmatter block scalars (BOS-3616)", () => {
  it("reads a folded description as one line", () => {
    expect(parseSkillMd(md("name: seo\ndescription: >\n  Comprehensive SEO analysis\n  for any site.\nallowed-tools:\n  - Read"))).toMatchObject({ name: "seo", description: "Comprehensive SEO analysis for any site." });
  });

  it("reads a literal description as one line too (a description is one line of text)", () => {
    expect(parseSkillMd(md("name: seo\ndescription: |\n  First line.\n  Second line.")).description).toBe("First line. Second line.");
  });

  it("reads the chomping and indentation variants (>-, >+, |-, >2)", () => {
    for (const head of [">-", ">+", ">2", ">2-"]) expect(parseSkillMd(md(`name: a\ndescription: ${head}\n  One\n  two`)).description, head).toBe("One two");
    expect(parseSkillMd(md("name: a\ndescription: |-\n  One\n  two")).description).toBe("One two");
  });

  it("reads a block with a blank line, a whitespace-only line, CRLF line ends, or a tab indent", () => {
    expect(parseSkillMd(md("name: a\ndescription: >\n  One\n\n  two")).description).toBe("One two");
    expect(parseSkillMd(md("name: a\ndescription: >\n  One\n   \n  two")).description).toBe("One two");
    expect(parseSkillMd(md("name: a\ndescription: >\n  One\n  two").replace(/\n/g, "\r\n")).description).toBe("One two");
    expect(parseSkillMd(md("name: a\ndescription: >\n\tOne\n\ttwo")).description).toBe("One two");
  });

  it("reads a block that starts after a blank line, or has a comment on the key line", () => {
    expect(parseSkillMd(md("name: a\ndescription: >\n\n  One\n  two")).description).toBe("One two");
    expect(parseSkillMd(md("name: a\ndescription: > # what it does\n  One\n  two")).description).toBe("One two");
  });

  it("keeps a colon inside the block and in a plain value", () => {
    expect(parseSkillMd(md('name: a\ndescription: >\n  Use it. Triggers on: "SEO", "audit".')).description).toBe('Use it. Triggers on: "SEO", "audit".');
    // Not valid YAML (a second colon in a plain value), but skills in the wild do it and Claude Code reads it.
    expect(parseSkillMd(md("name: a\ndescription: Use when: the user asks")).description).toBe("Use when: the user asks");
  });

  it("reads a folded name the same way", () => {
    expect(parseSkillMd(md("name: >-\n  release-notes\ndescription: Writes them.")).name).toBe("release-notes");
  });

  it("reads a plain value that continues on indented lines", () => {
    expect(parseSkillMd(md("name: a\ndescription: Writes release notes\n  in our style.")).description).toBe("Writes release notes in our style.");
  });

  it("reads quoted values, including a quote kept inside", () => {
    expect(parseSkillMd(md("name: 'a'\ndescription: 'It''s here.'")).description).toBe("It's here.");
    expect(parseSkillMd(md('name: a\ndescription: "Says \\"hi\\"."')).description).toBe('Says "hi".');
  });

  it("an empty folded block is no description, never the bare marker", () => {
    expect(parseSkillMd(md("name: a\ndescription: >\nallowed-tools: Read", "# Heading\n\nFirst line of the body.\n")).description).toBe("First line of the body.");
  });

  it("the body after the frontmatter is unchanged", () => {
    expect(parseSkillMd(md("name: a\ndescription: >\n  One\n  two", "Body text.\n")).body).toBe("Body text.\n");
  });
});
