import { expect, it } from "vitest";
import { launchArgs } from "../src/outgoing.js";

it("keeps the flags that shape the prompt and tools", () => {
  const argv = ["-e", "x.ts", "--tools", "read,bash", "-nc"];

  expect(launchArgs(argv)).toEqual(argv);
});

it("drops flags about the session itself, and messages", () => {
  const argv = ["--session", "old.jsonl", "--name", "leader", "hello"];

  expect(launchArgs(argv)).toEqual([]);
});
