import { describe, expect, it } from "vitest";
import { suggestArguments } from "../src/index.js";

describe("suggestArguments", () => {
  it("completes what the user has started to type", () => {
    expect(suggestArguments("b").map(({ value }) => value)).toEqual(["back"]);
  });

  it("offers nothing where Enter should run the command", () => {
    expect([...suggestArguments(""), ...suggestArguments("back")]).toEqual([]);
  });
});
