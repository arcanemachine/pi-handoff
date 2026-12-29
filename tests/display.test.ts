import { describe, expect, it } from "vitest";
import { renderPrompt, renderResult } from "../src/display.js";

const theme = { fg: (_color: string, text: string) => text } as any;
const keyHint = (_key: string, description: string) => description;

const lines = (component: any): string => component.render(80).join("\n");

describe("renderPrompt", () => {
  const render = (expanded: boolean) =>
    lines(
      renderPrompt(
        { content: "For the agent", details: { title: "The title" } } as any,
        { expanded, outputPad: 0, keyHint } as any,
        theme,
      ),
    );

  it("shows the agent's text only when expanded", () => {
    expect(render(false)).toContain("The title");
    expect(render(false)).not.toContain("For the agent");
    expect(render(true)).toContain("For the agent");
  });
});

describe("renderResult", () => {
  const render = (expanded: boolean, isError = false) =>
    lines(
      renderResult(
        {
          content: [{ type: "text", text: "The whole answer" }],
          details: { summary: "Answered" },
        },
        { expanded, isPartial: false },
        theme,
        { isError, keyHint } as any,
      ),
    );

  it("shows the whole answer only when expanded", () => {
    expect(render(false)).toContain("Answered");
    expect(render(false)).not.toContain("The whole answer");
    expect(render(true)).toContain("The whole answer");
  });

  it("always shows an error", () => {
    expect(render(false, true)).toContain("The whole answer");
  });
});
