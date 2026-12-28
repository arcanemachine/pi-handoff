import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { OUTGOING_ENV, OutgoingSession } from "./outgoing.js";
import {
  kickoffPrompt,
  replyPrompt,
  requestPrompt,
  wrapUpPrompt,
} from "./prompts.js";

const ENTRY_TYPE = "pi-handoff";
const SWITCH_ARG = "--switch";

/** Kept in the new session, so the exchange survives a reload. */
interface Link {
  sessionFile: string;
  provider?: string;
  model?: string;
  thinking: ReturnType<ExtensionAPI["getThinkingLevel"]>;
  focus: string;
  /** The old session has answered the new one's read-back. */
  confirmed: boolean;
  finished: boolean;
}

export default function piHandoff(pi: ExtensionAPI): void {
  const isOutgoing = process.env[OUTGOING_ENV] === "1";
  let pending:
    | { focus: string; ready: boolean; commands: string[] }
    | undefined;
  let outgoing: OutgoingSession | undefined;

  // Same tools as before, blocked here: removing any would miss the prompt cache.
  if (isOutgoing) {
    pi.on("tool_call", (event) =>
      event.toolName === "read"
        ? undefined
        : {
            block: true,
            reason:
              "Not run, and nothing was sent. This session has been handed off and is read-only: only read works. Write your full answer as plain text; the new session receives exactly that.",
          },
    );
  }

  pi.registerCommand("handoff", {
    description: "Hand this session off to a fresh one in the same window",
    handler: async (args, ctx) => {
      if (isOutgoing) return;
      if (args.trim() === SWITCH_ARG) {
        if (pending?.ready) await switchSession(ctx);
        return;
      }
      if (!ctx.sessionManager.getSessionFile()) {
        ctx.ui.notify("This session is not saved to disk.", "error");
        return;
      }
      if (args.trim() === "cancel") {
        ctx.ui.notify(
          pending ? "Handoff cancelled." : "No handoff is pending.",
        );
        pending = undefined;
        return;
      }
      pending = { focus: args.trim(), ready: false, commands: [] };
      pi.sendUserMessage(wrapUpPrompt(pending.focus), {
        deliverAs: "followUp",
      });
    },
  });

  async function switchSession(ctx: ExtensionCommandContext): Promise<void> {
    await ctx.waitForIdle();
    const { focus, commands } = pending!;
    pending = undefined;
    const model = ctx.model;
    const thinking = pi.getThinkingLevel();
    const link: Link = {
      sessionFile: ctx.sessionManager.getSessionFile()!,
      provider: model?.provider,
      model: model?.id,
      thinking,
      focus,
      confirmed: false,
      finished: false,
    };
    const result = await ctx.newSession({
      parentSession: link.sessionFile,
      setup: async (manager) => {
        manager.appendCustomEntry(ENTRY_TYPE, link);
      },
      withSession: async (next) => {
        for (const command of commands) {
          next.ui.notify(`Running ${command}`, "info");
          await next.sendUserMessage(command, { expandPromptTemplates: true });
        }
        await next.sendUserMessage(kickoffPrompt(focus, commands));
      },
    });
    if (result.cancelled) ctx.ui.notify("Handoff cancelled.", "warning");
  }

  // Only a command can replace the session, so the ready call ends the run and this starts the command.
  pi.on("agent_settled", () => {
    if (pending?.ready)
      pi.sendUserMessage(`/handoff ${SWITCH_ARG}`, {
        expandPromptTemplates: true,
      });
  });

  // Pi starts a new session on its default model, so carry over the one in use.
  pi.on("session_start", async ({ reason }, ctx) => {
    const link = reason === "new" && findLink(ctx);
    if (!link) return;
    const model =
      link.provider &&
      link.model &&
      ctx.modelRegistry.find(link.provider, link.model);
    if (model && !(await pi.setModel(model)))
      ctx.ui.notify(`No access to ${link.model}.`, "warning");
    pi.setThinkingLevel(link.thinking);
  });

  pi.on("session_shutdown", () => outgoing?.stop());

  pi.registerTool({
    name: "handoff",
    label: "Handoff",
    description:
      "Session handoff started by the user with /handoff. Outgoing session: ready. New session: request, then reply until confirmed, then finish.",
    parameters: Type.Object({
      action: StringEnum(["ready", "request", "reply", "finish"] as const),
      message: Type.Optional(
        Type.String({
          description:
            "request: what you have read and done; reply: your understanding and questions",
        }),
      ),
      commands: Type.Optional(
        Type.Array(Type.String({ pattern: "^/" }), {
          description:
            "ready: slash commands the new session runs first, such as rejoining a message bus",
        }),
      ),
    }),
    executionMode: "sequential",
    async execute(_id, { action, message, commands }, signal, _onUpdate, ctx) {
      if (action === "ready") {
        if (!pending)
          throw new Error("No handoff is pending. Only the user starts one.");
        pending.ready = true;
        pending.commands = commands ?? [];
        return {
          content: [{ type: "text", text: "Switching to the new session." }],
          details: undefined,
          terminate: true,
        };
      }

      const link = findLink(ctx);
      if (!link || link.finished)
        throw new Error("There is no previous session to talk to.");
      if (action === "finish") {
        if (!link.confirmed)
          throw new Error(
            "Send your understanding with action reply first, so the previous session can correct it.",
          );
        outgoing?.stop();
        outgoing = undefined;
        pi.appendEntry(ENTRY_TYPE, { ...link, finished: true });
        return {
          content: [{ type: "text", text: "Handoff finished." }],
          details: undefined,
        };
      }

      if (!message?.trim()) throw new Error(`${action} needs a message.`);
      outgoing ??= new OutgoingSession({
        ...link,
        cwd: ctx.cwd,
        extraArgs: resourceArgs(process.argv.slice(2)),
      });
      const answer = await outgoing.ask(
        action === "request"
          ? requestPrompt(message, link.focus)
          : replyPrompt(message),
        signal,
      );
      if (action === "reply" && !link.confirmed)
        pi.appendEntry(ENTRY_TYPE, { ...link, confirmed: true });
      return {
        content: [{ type: "text", text: answer.text }],
        details: { usage: answer.usage },
      };
    },
  });
}

function findLink(ctx: ExtensionContext): Link | undefined {
  const entry = ctx.sessionManager
    .getBranch()
    .findLast(
      (entry) => entry.type === "custom" && entry.customType === ENTRY_TYPE,
    );
  return entry?.type === "custom" ? (entry.data as Link) : undefined;
}

/** Flags that decide which extensions load, which the reopened session needs to have the same tools. */
export function resourceArgs(argv: string[]): string[] {
  const kept: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (["-e", "--extension"].includes(argv[i]!) && argv[i + 1])
      kept.push(argv[i]!, argv[++i]!);
    else if (["-ne", "--no-extensions", "--no-mcp"].includes(argv[i]!))
      kept.push(argv[i]!);
  }
  return kept;
}
