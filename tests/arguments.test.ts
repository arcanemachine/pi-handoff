import { describe, expect, it } from "vitest";
import { suggestArguments } from "../src/index.js";

describe("suggestArguments", () => {
  it("offers a no-focus choice first and then every option", () => {
    expect(suggestArguments("").map(({ value }) => value)).toEqual([
      "",
      "back",
      "next",
      "cancel",
    ]);
  });

  it("completes what the user has started to type", () => {
    expect(suggestArguments("b").map(({ value }) => value)).toEqual(["back"]);
  });

  it("offers nothing for an exact option or a focus", () => {
    expect([
      ...suggestArguments("back"),
      ...suggestArguments("fix it"),
    ]).toEqual([]);
  });
});
