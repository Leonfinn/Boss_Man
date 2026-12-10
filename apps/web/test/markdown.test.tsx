// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Markdown } from "../src/components/Markdown";

afterEach(cleanup);

describe("wiki links", () => {
  it("renders [[slug]] and [[slug#Section]] as links to the wiki page", () => {
    render(<Markdown text="See [[research/landscape]] and [[deploy#Rollback]]." wikiCompanyId="c1" />);
    expect(screen.getByRole("link", { name: "research/landscape" }).getAttribute("href")).toBe("#/wiki/c1/research/landscape");
    expect(screen.getByRole("link", { name: "deploy#Rollback" }).getAttribute("href")).toBe("#/wiki/c1/deploy#Rollback");
  });

  it("gives headings an id a section link can land on", () => {
    render(<Markdown text={"# Skipped: class-level-regression-tests (QA agents)\n\nBody."} />);
    expect(screen.getByRole("heading", { name: "Skipped: class-level-regression-tests (QA agents)" }).id).toBe("skipped-class-level-regression-tests-qa-agents");
  });
});

describe("tables in a wiki page (BOS-3804)", () => {
  it("puts a table that scrolls sideways on a phone in a focusable, named region", () => {
    render(<Markdown text={"| A | B |\n| - | - |\n| 1 | 2 |"} />);
    const region = screen.getByRole("region", { name: "Table, scrolls sideways" });
    expect(region.getAttribute("tabindex")).toBe("0");
    expect(region.querySelector("table")).not.toBeNull();
  });
});

describe("images in a wiki page", () => {
  it("shows a ticket image inline from the company's image route", () => {
    render(<Markdown text="![Leap year result](/api/ticket-images/11111111-2222-3333-4444-555555555555)" wikiCompanyId="c1" />);
    expect(screen.getByRole("img", { name: "Leap year result" }).getAttribute("src")).toBe("/api/ticket-images/11111111-2222-3333-4444-555555555555");
  });
});
