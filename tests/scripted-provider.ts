import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
} from "@earendil-works/pi-ai";

/**
 * A fake model that does what the last message says:
 * - "CALL <tool> <json>" calls that tool, then repeats the tool's result.
 * - "SAY <text>" is answered with that text.
 * - "HANG" never answers, "SLOW" answers after a second, and "FAIL" fails.
 * - "FULL" reports a context so full that Pi compacts it.
 * - "STALL" as a handoff's focus never answers in the new session only.
 * - Anything else is answered with the conversation's first message and the number of user messages.
 */
export default function scriptedProvider(pi: ExtensionAPI): void {
  pi.registerCommand("test-reload", {
    handler: async (_args, ctx) => ctx.reload(),
  });

  pi.registerCommand("test-name", {
    handler: async (args) => pi.setSessionName(args),
  });

  // Refuses the next switch, as another extension may.
  let refuses = false;
  pi.registerCommand("test-refuse", {
    handler: async () => {
      refuses = true;
    },
  });
  pi.on("session_before_switch", () =>
    refuses ? { cancel: true } : undefined,
  );

  // Takes its time to shut down, which leaves the interrupted session running for a moment.
  let isSlow = false;
  pi.registerCommand("test-slow-shutdown", {
    handler: async () => {
      isSlow = true;
    },
  });
  pi.on("session_shutdown", async () => {
    if (isSlow) await new Promise((resolve) => setTimeout(resolve, 300));
  });

  pi.registerCommand("test-run", {
    handler: async () => pi.sendUserMessage("SLOW"),
  });

  // The reopened session has nobody to answer this; it goes on only if the dialog is declined.
  if (process.env.PI_HANDOFF_OUTGOING)
    pi.on("before_agent_start", async (_event, ctx) => {
      await ctx.ui.confirm("Test", "Is anybody there?");
    });

  pi.registerProvider("scripted", {
    name: "Scripted",
    baseUrl: "http://127.0.0.1:1",
    api: "scripted-api",
    apiKey: "dummy",
    models: ["default", "chosen"].map((id) => ({
      id,
      name: id,
      input: ["text"],
      reasoning: true,
      contextWindow: 100_000,
      maxTokens: 1_000,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    })),
    streamSimple(model: any, context: any, options: any) {
      const stream = createAssistantMessageEventStream();
      const users = context.messages.filter((m: any) => m.role === "user");
      // What the agent is told about its permission comes after the user's words.
      const last = context.messages.findLast(
        (m: any) => !textOf(m).includes("hand this session off yourself"),
      );
      const text = textOf(last);
      const message: AssistantMessage = {
        role: "assistant",
        content: [],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 1,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: Date.now(),
      };
      const fail = (reason: "error" | "aborted", errorMessage: string) => {
        message.stopReason = reason;
        message.errorMessage = errorMessage;
        stream.push({ type: "error", reason, error: message });
        stream.end();
      };
      const calls =
        last.role === "user"
          ? [...text.matchAll(/^CALL (\w+) (\{.*\})$/gm)]
          : [];
      // Close to the context window, so Pi compacts the session.
      if (last.role === "user" && /^FULL$/m.test(text))
        message.usage.input = message.usage.totalTokens = 99_000;
      const hangs =
        text.includes("HANG") ||
        (text.includes("You are taking over") && text.includes("STALL"));
      queueMicrotask(() => {
        stream.push({ type: "start", partial: message });
        if (last.role === "user" && hangs) {
          options?.signal?.addEventListener("abort", () =>
            fail("aborted", "aborted"),
          );
          return;
        }
        if (last.role === "user" && text === "SLOW") {
          setTimeout(() => {
            stream.push({ type: "done", reason: "stop", message });
            stream.end();
          }, 1000);
          return;
        }
        if (last.role === "user" && text.includes("FAIL"))
          return fail("error", "scripted failure");
        if (calls.length > 0) {
          message.stopReason = "toolUse";
          for (const [index, call] of calls.entries())
            message.content.push({
              type: "toolCall",
              id: `call-${Date.now()}-${index}`,
              name: call[1]!,
              arguments: JSON.parse(call[2]!),
            });
        } else {
          message.content.push({
            type: "text",
            text:
              last.role === "user" && text.match(/^SAY (.*)$/m)
                ? text.match(/^SAY (.*)$/m)![1]!
                : last.role === "toolResult"
                  ? `Tool said: ${text}`
                  : `First message: ${textOf(users[0])} (${users.length} in all)`,
          });
        }
        stream.push({
          type: "done",
          reason: message.stopReason as "stop" | "toolUse",
          message,
        });
        stream.end();
      });
      return stream;
    },
  } as any);
}

function textOf(message: any): string {
  return typeof message.content === "string"
    ? message.content
    : message.content
        .filter((part: any) => part.type === "text")
        .map((part: any) => part.text)
        .join("\n");
}
