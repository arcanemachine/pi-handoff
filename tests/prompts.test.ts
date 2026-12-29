import { describe, expect, it } from "vitest";
import { rejectsUnderstanding } from "../src/prompts.js";

describe("rejectsUnderstanding", () => {
  it("finds a rejection, with or without markup and a reason", () => {
    for (const answer of [
      "Two mistakes.\n\nNot confirmed: the branch is wrong",
      "Two mistakes.\n\n**Not confirmed:** the branch is wrong",
      "not confirmed.",
    ])
      expect(rejectsUnderstanding(answer)).toBe(true);
  });

  it("accepts a confirmation, or an answer without a verdict", () => {
    for (const answer of [
      "One small thing.\n\n**Confirmed**",
      "All right.",
      "The fix is not confirmed by a test yet.\nConfirmed",
    ])
      expect(rejectsUnderstanding(answer)).toBe(false);
  });

  it("goes by the last verdict", () => {
    expect(
      rejectsUnderstanding("Not confirmed yet: the login fix.\nConfirmed"),
    ).toBe(false);
  });
});
