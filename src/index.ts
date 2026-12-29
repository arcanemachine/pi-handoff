import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { existsSync } from "node:fs";
import { Type } from "typebox";
import { renderCall, renderPrompt, renderResult } from "./display.js";
import {
  copySession,
  deleteCopy,
  matchesOriginal,
  OUTGOING_ENV,
  OutgoingSession,
  type SessionCopy,
} from "./outgoing.js";
import {
  introduction,
  kickoffPrompt,
  rejectsUnderstanding,
  replyPrompt,
  requestPrompt,
  wrapUpPrompt,
} from "./prompts.js";

const ENTRY_TYPE = "pi-handoff";
const PROMPT_TYPE = "pi-handoff-prompt";
const SWITCH_ARG = "--switch";
const ALLOW_FLAG = "handoff-allow";

/** Kept in the new session, so the exchange survives a reload. */
interface Link {
  sessionFile: string;
  provider?: string;
  model?: string;
  thinking: ReturnType<ExtensionAPI["getThinkingLevel"]>;
  focus: string;
  copy?: SessionCopy;
  /** The old session has confirmed the new one's read-back, or has answered a second one. */
  confirmed: boolean;
  /** The old session has turned down a read-back. */
  rejected?: boolean;
  finished: boolean;
}

export default function piHandoff(pi: ExtensionAPI): void {
  const isOutgoing = process.env[OUTGOING_ENV] === "1";
  let pending:
    { focus: string; ready: boolean; commands: string[] } | undefined;
  let outgoing: OutgoingSession | undefined;

  // The old session is questioned for its full context, so never swap that for a summary unless it no longer fits.
  pi.on("session_before_compact", ({ reason }) =>
    (isOutgoing && reason !== "overflow") || (pending && reason === "threshold")
      ? { cancel: true }
      : undefined,
  );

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

  pi.registerMessageRenderer(PROMPT_TYPE, renderPrompt);

  function showStatus(ctx: ExtensionContext): void {
    const link = findLink(ctx);
    ctx.ui.setStatus(
      "handoff",
      pending
        ? "handoff: wrapping up · /handoff cancel"
        : link && !link.finished
          ? "handoff: taking over"
          : undefined,
    );
  }

  pi.registerFlag(ALLOW_FLAG, {
    description: "Let the agent start a handoff itself",
    type: "boolean",
    default: false,
  });

  pi.registerCommand("handoff", {
    description: "Hand this session off to a fresh one in the same window",
    handler: async (args, ctx) => {
      if (isOutgoing) return;
      if (args.trim() === SWITCH_ARG) {
        if (pending?.ready) await switchSession(ctx);
        return;
      }
      const sessionFile = ctx.sessionManager.getSessionFile();
      if (!sessionFile || !existsSync(sessionFile)) {
        ctx.ui.notify("This session is not saved to disk.", "error");
        return;
      }
      if (args.trim() === "cancel") {
        ctx.ui.notify(
          pending ? "Handoff cancelled." : "No handoff is pending.",
        );
        pending = undefined;
        showStatus(ctx);
        return;
      }
      pending = { focus: args.trim(), ready: false, commands: [] };
      showStatus(ctx);
      pi.sendMessage(
        {
          customType: PROMPT_TYPE,
          content: wrapUpPrompt(pending.focus),
          display: true,
          details: { title: "Handoff: wrapping up this session" },
        },
        { deliverAs: "followUp", triggerTurn: true },
      );
    },
  });

  async function switchSession(ctx: ExtensionCommandContext): Promise<void> {
    await ctx.waitForIdle();
    if (!pending?.ready) return;
    const { focus, commands } = pending;
    pending = undefined;
    const previousName = sessionName(ctx);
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
        // Before the commands run, so that one of them can still pick another name.
        manager.appendSessionInfo(nextSessionName(previousName));
      },
      withSession: async (next) => {
        for (const command of commands) {
          next.ui.notify(`Running ${command}`, "info");
          // A failed command must not stop the handoff; an error thrown from here would close Pi.
          try {
            await next.sendUserMessage(command, {
              expandPromptTemplates: true,
              deliverAs: "followUp",
            });
          } catch (error) {
            next.ui.notify(`${command} failed: ${error}`, "warning");
          }
        }
        // A command may have started a run already.
        try {
          await next.sendMessage(
            {
              customType: PROMPT_TYPE,
              content: kickoffPrompt(focus, commands),
              display: true,
              details: { title: `Continuing from "${previousName}"` },
            },
            { deliverAs: "followUp", triggerTurn: true },
          );
        } catch (error) {
          next.ui.notify(`The handoff could not start: ${error}`, "error");
        }
      },
    });
    if (result.cancelled) ctx.ui.notify("Handoff cancelled.", "warning");
  }

  // Only a command can replace the session, so the ready call ends the run and this starts the command.
  pi.on("agent_settled", ({ aborted }) => {
    if (pending && aborted) pending.ready = false;
    if (pending?.ready)
      pi.sendUserMessage(`/handoff ${SWITCH_ARG}`, {
        expandPromptTemplates: true,
      });
  });

  // Something the user says after that, such as "wait", comes first.
  pi.on("message_start", ({ message }) => {
    if (pending && message.role === "user") pending.ready = false;
  });

  // Pi starts a new session on its default model, so carry over the one in use.
  pi.on("session_start", async ({ reason }, ctx) => {
    showStatus(ctx);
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
      "Hand this session off to a fresh one, which can question it. Started by the user with /handoff, or by you with start if they launched Pi with --handoff-allow. Outgoing session: ready. New session: request, then reply until confirmed, then finish.",
    parameters: Type.Object({
      action: StringEnum([
        "start",
        "ready",
        "request",
        "reply",
        "finish",
      ] as const),
      message: Type.Optional(
        Type.String({
          description:
            "start: optional focus for the new session; request: what you have read and done; reply: your understanding and questions",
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
      if (action === "start") {
        if (pi.getFlag(ALLOW_FLAG) !== true)
          throw new Error(
            "The user has not allowed you to start a handoff. They can type /handoff, or launch Pi with --handoff-allow.",
          );
        if (!ctx.sessionManager.getSessionFile())
          throw new Error("This session is not saved to disk.");
        const previous = findLink(ctx);
        if (previous && !previous.finished)
          throw new Error("Finish the handoff you are receiving first.");
        const focus = message?.trim() ?? "";
        pending = { focus, ready: false, commands: [] };
        showStatus(ctx);
        return {
          content: [{ type: "text", text: wrapUpPrompt(focus) }],
          details: { summary: "Wrapping up this session" },
        };
      }

      if (action === "ready") {
        if (!pending) throw new Error("No handoff has been started.");
        pending.ready = true;
        pending.commands = commands ?? [];
        return {
          content: [
            {
              type: "text",
              text: "Pi switches to the new session when this turn ends. If the user says something first, answer it, and call ready again once they are happy to switch.",
            },
          ],
          details: { summary: "Switching to the new session" },
          terminate: true,
        };
      }

      let link = findLink(ctx);
      if (!link || link.finished)
        throw new Error("There is no previous session to talk to.");
      if (action === "finish") {
        if (!link.confirmed)
          throw new Error(
            link.rejected
              ? "The previous session did not confirm your understanding. Put right what it said, and send action reply once more."
              : "Send your understanding with action reply first, so the previous session can correct it.",
          );
        await outgoing?.stop();
        outgoing = undefined;
        if (link.copy) deleteCopy(link.copy);
        pi.appendEntry(ENTRY_TYPE, {
          ...link,
          copy: undefined,
          finished: true,
        });
        showStatus(ctx);
        return {
          content: [{ type: "text", text: "Handoff finished." }],
          details: { summary: "Handoff finished" },
        };
      }

      if (!message?.trim()) throw new Error(`${action} needs a message.`);
      const isNewCopy =
        !link.copy || !matchesOriginal(link.copy, link.sessionFile);
      if (isNewCopy) {
        await outgoing?.stop();
        outgoing = undefined;
        if (link.copy) deleteCopy(link.copy);
        link = { ...link, copy: copySession(link.sessionFile) };
        pi.appendEntry(ENTRY_TYPE, link);
      }
      outgoing ??= new OutgoingSession({
        ...link,
        sessionFile: link.copy!.file,
        cwd: ctx.cwd,
        extraArgs: [
          ...launchArgs(process.argv.slice(2)),
          ctx.isProjectTrusted() ? "--approve" : "--no-approve",
        ],
      });
      const question =
        action === "request"
          ? requestPrompt(message, link.focus)
          : replyPrompt(message);
      const answer = await outgoing.ask(
        isNewCopy ? `${introduction}\n\n${question}` : question,
        signal,
      );
      const rejects = action === "reply" && rejectsUnderstanding(answer.text);
      // It can hold up the finish only once, so that two sessions that disagree don't go on forever.
      if (action === "reply" && !link.confirmed)
        pi.appendEntry(
          ENTRY_TYPE,
          rejects && !link.rejected
            ? { ...link, rejected: true }
            : { ...link, confirmed: true },
        );
      return {
        content: [{ type: "text", text: answer.text }],
        details: {
          usage: answer.usage,
          summary:
            action === "request"
              ? "The previous session answered"
              : rejects
                ? "The previous session did not confirm"
                : "The previous session confirmed",
        },
      };
    },
    renderCall,
    renderResult,
  });
}

/** An unnamed session goes by its first message, as in /resume. */
function sessionName(ctx: ExtensionContext): string {
  return (
    ctx.sessionManager.getSessionName() ?? firstUserMessage(ctx) ?? "Handoff"
  );
}

/** "Name" is followed by "Name (2)", then "Name (3)". */
function nextSessionName(name: string): string {
  const [, base, number] = name.match(/^(.*?)(?: \((\d+)\))?$/s)!;
  return `${base} (${Number(number ?? 1) + 1})`;
}

function firstUserMessage(ctx: ExtensionContext): string | undefined {
  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type !== "message" || entry.message.role !== "user") continue;
    const { content } = entry.message;
    const text =
      typeof content === "string"
        ? content
        : content
            .map((part) => (part.type === "text" ? part.text : ""))
            .join(" ");
    const line = text.replace(/\s+/g, " ").trim();
    if (line)
      return line.length > 60 ? `${line.slice(0, 59).trimEnd()}…` : line;
  }
  return undefined;
}

function findLink(ctx: ExtensionContext): Link | undefined {
  const entry = ctx.sessionManager
    .getBranch()
    .findLast(
      (entry) => entry.type === "custom" && entry.customType === ENTRY_TYPE,
    );
  return entry?.type === "custom" ? (entry.data as Link) : undefined;
}

const FLAGS_WITH_VALUE = new Set(
  "-e --extension --skill --prompt-template -t --tools -xt --exclude-tools --system-prompt --append-system-prompt".split(
    " ",
  ),
);
const FLAGS = new Set(
  "-ne --no-extensions --no-mcp -ns --no-skills -np --no-prompt-templates -nt --no-tools -nbt --no-builtin-tools -nc --no-context-files".split(
    " ",
  ),
);

/** The launch flags that shape the prompt and tools, which must match for the reopened session to hit the cache. */
export function launchArgs(argv: string[]): string[] {
  const kept: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]!;
    if (FLAGS.has(flag)) kept.push(flag);
    else if (FLAGS_WITH_VALUE.has(flag) && i + 1 < argv.length)
      kept.push(flag, argv[++i]!);
  }
  return kept;
}
