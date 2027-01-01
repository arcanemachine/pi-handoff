import { describe, expect, it } from "vitest";
import { suggestArguments } from "../src/index.js";

describe("suggestArguments", () => {
  it("offers a no-focus choice first and then every option", () => {
    expect(suggestArguments("").map(({ value }) => value)).toEqual([
      "",
      "agent-driven",
      "back",
      "cancel",
      "next",
    ]);
  });

  it("completes what the user has started to type", () => {
    expect(suggestArguments("b").map(({ value }) => value)).toEqual(["back"]);
  });

  it("offers the choices after agent-driven", () => {
    const offered = (prefix: string) =>
      suggestArguments(prefix).map(({ value }) => value);

    expect(offered("agent-driven ")).toEqual([
      "agent-driven allow",
      "agent-driven allow-once",
      "agent-driven deny",
    ]);
    expect(offered("agent-driven d")).toEqual(["agent-driven deny"]);
    // Enter must run this, and not pick allow-once.
    expect(offered("agent-driven allow")).toEqual([]);
  });

  it("offers --force only once a dash is typed", () => {
    expect(suggestArguments("back ")).toEqual([]);
    expect(suggestArguments("next -").map(({ value }) => value)).toEqual([
      "next --force",
    ]);
    expect(suggestArguments("back --force")).toEqual([]);
  });

  it("offers nothing for an exact option or a focus", () => {
    expect([
      ...suggestArguments("back"),
      ...suggestArguments("fix it"),
    ]).toEqual([]);
  });
});
