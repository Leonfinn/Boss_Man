// Row 60: the swap's colour-name helpers. bareName is the Docker API's leading-slash-free container name, and colourRef picks the
// name to use for a colour (BOS-2804): an existing colour keeps whatever name it has, a missing one gets the install's name.
// Pure calls only, with made-up values; no Docker, network or disk is touched.
import { describe, expect, test } from "vitest";
import type { Config, SwapConfig } from "../src/config.js";
import type { ContainerInfo } from "../src/docker.js";
import { bareName, colourRef, type Colours } from "../src/swap.js";

const container = (name?: string): ContainerInfo => ({ Id: "made-up", Name: name, Config: { Labels: {} }, State: {} });

/** Only cfg.swap.nameProject is read, so a minimal object cast to the full type is enough. */
const cfgWith = (nameProject: string | null): Config & { swap: SwapConfig } => ({ swap: { nameProject } }) as unknown as Config & { swap: SwapConfig };

describe("bareName", () => {
  test("removes the Docker API's leading slash", () => {
    expect(bareName(container("/server-blue"))).toBe("server-blue");
  });

  test("leaves a name with no leading slash alone", () => {
    expect(bareName(container("myproj-server-green"))).toBe("myproj-server-green");
  });

  test("removes only the first leading slash", () => {
    expect(bareName(container("//server-blue"))).toBe("/server-blue");
  });

  test("a missing name is the empty string", () => {
    expect(bareName(container())).toBe("");
  });

  test("an empty name is the empty string", () => {
    expect(bareName(container(""))).toBe("");
  });
});

describe("colourRef", () => {
  const blue = container("/server-blue");

  test("an existing colour keeps its own name, without the slash", () => {
    const cols: Colours = { blue };
    expect(colourRef(cfgWith(null), cols, "blue")).toBe("server-blue");
  });

  test("an existing colour keeps its old fixed name even when the install sets a name project", () => {
    const cols: Colours = { blue };
    expect(colourRef(cfgWith("myproj"), cols, "blue")).toBe("server-blue");
  });

  test("an existing colour made under a name project keeps that name", () => {
    const cols: Colours = { green: container("/myproj-server-green") };
    expect(colourRef(cfgWith("myproj"), cols, "green")).toBe("myproj-server-green");
  });

  test("a missing colour gets the old fixed name when there is no name project", () => {
    expect(colourRef(cfgWith(null), {}, "blue")).toBe("server-blue");
    expect(colourRef(cfgWith(null), {}, "green")).toBe("server-green");
  });

  test("a missing colour gets the project's name when a name project is set", () => {
    expect(colourRef(cfgWith("myproj"), {}, "blue")).toBe("myproj-server-blue");
    expect(colourRef(cfgWith("myproj"), {}, "green")).toBe("myproj-server-green");
  });

  test("only the colour asked for is read: the other colour's name is never used", () => {
    const cols: Colours = { blue: container("/myproj-server-blue") };
    expect(colourRef(cfgWith("myproj"), cols, "green")).toBe("myproj-server-green");
  });

  test("an existing colour with no usable name falls back to the name it would be made under", () => {
    const cols: Colours = { blue: container() };
    expect(colourRef(cfgWith(null), cols, "blue")).toBe("server-blue");
    expect(colourRef(cfgWith("myproj"), cols, "blue")).toBe("myproj-server-blue");
  });
});
