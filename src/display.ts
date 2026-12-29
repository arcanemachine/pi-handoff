import type {
  AgentToolResult,
  MessageRenderer,
  Theme,
  ToolDefinition,
  ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";

type ToolRenderContext = Parameters<
  NonNullable<ToolDefinition["renderCall"]>
>[2];

/** Shown instead of a prompt's text, which is written for the agent. */
export interface PromptDetails {
  title: string;
}

export interface HandoffDetails {
  usage?: unknown;
  /** The outcome in a few words. */
  summary: string;
}

const CALL_TITLES: Record<string, string> = {
  start: "Starting a handoff",
  ready: "Ready to switch",
  request: "Asking the previous session for its handoff",
  reply: "Checking my understanding with the previous session",
  finish: "Finishing the handoff",
  ask: "Asking the previous session a late question",
};

export const renderPrompt: MessageRenderer<PromptDetails> = (
  { content, details },
  { expanded, outputPad, keyHint },
  theme,
) => {
  const title = theme.fg("accent", details?.title ?? "Handoff");
  const rest = expanded
    ? `\n\n${theme.fg("muted", getText(content))}`
    : ` ${theme.fg("dim", `(${keyHint("app.tools.expand", "to expand")})`)}`;
  return new Text(title + rest, outputPad, 0);
};

export function renderCall(
  args: { action?: unknown; message?: string },
  theme: Theme,
  { expanded }: Pick<ToolRenderContext, "expanded">,
): Text {
  const title = CALL_TITLES[String(args.action)] ?? "Handoff";
  const message =
    expanded && args.message ? `\n\n${theme.fg("muted", args.message)}\n` : "";
  return new Text(theme.fg("toolTitle", theme.bold(title)) + message, 0, 0);
}

export function renderResult(
  { content, details }: AgentToolResult<HandoffDetails | undefined>,
  { expanded, isPartial }: ToolRenderResultOptions,
  theme: Theme,
  { isError, keyHint }: Pick<ToolRenderContext, "isError" | "keyHint">,
): Text {
  if (isPartial) return new Text("", 0, 0);
  const text = getText(content);
  if (isError) return new Text(theme.fg("error", text), 0, 0);
  const summary = theme.fg("muted", details?.summary ?? "Done");
  return new Text(
    expanded
      ? `${summary}\n\n${theme.fg("toolOutput", text)}`
      : `${summary} ${theme.fg("dim", `(${keyHint("app.tools.expand", "to expand")})`)}`,
    0,
    0,
  );
}

function getText(content: string | { type: string; text?: string }[]): string {
  return typeof content === "string"
    ? content
    : content.map((part) => part.text ?? "").join("\n");
}
