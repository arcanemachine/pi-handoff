import {
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  SessionManager,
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
  type Answer,
  type SessionCopy,
} from "./outgoing.js";
import {
  introduction,
  kickoffPrompt,
  lateQuestionPrompt,
  rejectsUnderstanding,
  replyPrompt,
  requestPrompt,
  returnedPrompt,
  wrapUpPrompt,
} from "./prompts.js";

const ENTRY_TYPE = "pi-handoff";
const PROMPT_TYPE = "pi-handoff-prompt";
/** Marks the old session, so that it knows when the user comes back to it. */
const HANDED_OFF_TYPE = "pi-handoff-handed-off";
const SWITCH_ARG = "--switch";
const ALLOW_FLAG = "handoff-allow";

type ReplacedSessionContext = Parameters<
  NonNullable<
    NonNullable<
      Parameters<ExtensionCommandContext["switchSession"]>[1]
    >["withSession"]
  >
>[0];

/** Kept in the new session, so the exchange survives a reload. */
interface Link {
  sessionFile: string;
  provider?: string;
  model?: string;
  thinking: ReturnType<ExtensionAPI["getThinkingLevel"]>;
  focus: string;
  /** Slash commands that give the new session the old one's setup. */
  commands?: string[];
  copy?: SessionCopy;
  /** The copy has answered a message that opened with the introduction. */
  introduced?: boolean;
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
    const link = findLink(ctx.sessionManager);
    ctx.ui.setStatus(
      "handoff",
      pending
        ? "handoff: wrapping up · /handoff cancel"
        : link && !link.finished
          ? "handoff: taking over"
          : wasHandedOff(ctx)
            ? "handed off · /handoff next"
            : undefined,
    );
  }

  pi.registerFlag(ALLOW_FLAG, {
    description: "Let the agent start a handoff itself",
    type: "boolean",
    default: false,
  });

  pi.registerCommand("handoff", {
    description:
      "Hand this session off to a fresh one in the same window, or go back to the previous one",
    // While suggestions are open, Enter picks one instead of running the command, so offer only what is still to be typed.
    getArgumentCompletions: (prefix) =>
      [
        {
          value: "back",
          label: "back",
          description: "Go to the previous session",
        },
        {
          value: "next",
          label: "next",
          description: "Return to the newer session",
        },
        {
          value: "cancel",
          label: "cancel",
          description: "Stop a handoff before the switch",
        },
      ].filter(
        ({ value }) => prefix && value !== prefix && value.startsWith(prefix),
      ),
    handler: async (args, ctx) => {
      if (isOutgoing) return;
      if (args.trim() === SWITCH_ARG) {
        if (pending?.ready) await switchSession(ctx);
        return;
      }
      if (args.trim() === "back") return goBack(ctx);
      if (args.trim() === "next") return goToNext(ctx);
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

  async function goBack(ctx: ExtensionCommandContext): Promise<void> {
    const link = findLink(ctx.sessionManager);
    if (!link)
      return ctx.ui.notify(
        "This session didn't come from a handoff.",
        "warning",
      );
    if (!existsSync(link.sessionFile))
      return ctx.ui.notify("The previous session has been deleted.", "error");
    if (await confirmLeaving(ctx)) await ctx.switchSession(link.sessionFile);
  }

  async function goToNext(ctx: ExtensionCommandContext): Promise<void> {
    const next = await findNextSession(ctx);
    if (!next)
      return ctx.ui.notify("No newer session came from this one.", "warning");
    if (!(await confirmLeaving(ctx))) return;
    await ctx.switchSession(next.file, {
      withSession: (replaced) =>
        runCommands(replaced, next.link.commands ?? []),
    });
  }

  async function switchSession(ctx: ExtensionCommandContext): Promise<void> {
    await ctx.waitForIdle();
    if (!pending?.ready) return;
    const { focus, commands } = pending;
    pending = undefined;
    const previousName = getSessionName(ctx);
    const model = ctx.model;
    const thinking = pi.getThinkingLevel();
    const link: Link = {
      sessionFile: ctx.sessionManager.getSessionFile()!,
      provider: model?.provider,
      model: model?.id,
      thinking,
      focus,
      commands,
      confirmed: false,
      finished: false,
    };
    pi.appendEntry(HANDED_OFF_TYPE, {
      handedOff: true,
      sessionId: ctx.sessionManager.getSessionId(),
    });
    const result = await ctx.newSession({
      parentSession: link.sessionFile,
      setup: async (manager) => {
        manager.appendCustomEntry(ENTRY_TYPE, link);
        // Before the commands run, so that one of them can still pick another name.
        manager.appendSessionInfo(buildNextSessionName(previousName));
      },
      withSession: async (next) => {
        await runCommands(next, commands);
        // A command may have started a run already.
        try {
          await next.sendMessage(
            {
              customType: PROMPT_TYPE,
              content: kickoffPrompt(focus, commands),
              display: true,
              details: {
                title: `Continuing from "${previousName}" · /handoff back to return`,
              },
            },
            { deliverAs: "followUp", triggerTurn: true },
          );
        } catch (error) {
          next.ui.notify(`The handoff could not start: ${error}`, "error");
        }
      },
    });
    if (result.cancelled) {
      pi.appendEntry(HANDED_OFF_TYPE, { handedOff: false });
      showStatus(ctx);
      ctx.ui.notify("Handoff cancelled.", "warning");
    }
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
    const link = findLink(ctx.sessionManager);
    if (!link || isOutgoing) return;
    if (reason !== "new") {
      if (!link.finished && reason !== "reload")
        ctx.ui.notify(
          "This session's handoff isn't finished. Send a message to continue it.",
          "info",
        );
      return;
    }
    const model =
      link.provider &&
      link.model &&
      ctx.modelRegistry.find(link.provider, link.model);
    if (model && !(await pi.setModel(model)))
      ctx.ui.notify(`No access to ${link.model}.`, "warning");
    pi.setThinkingLevel(link.thinking);
  });

  // Once per visit: the newer session may have moved on between two of them.
  let toldOfReturn = false;
  pi.on("before_agent_start", (_event, ctx) => {
    if (isOutgoing || toldOfReturn || !wasHandedOff(ctx)) return;
    toldOfReturn = true;
    return {
      message: {
        customType: PROMPT_TYPE,
        content: returnedPrompt(
          ctx.sessionManager.getSessionFile()!,
          ctx.sessionManager.getSessionDir(),
        ),
        display: true,
        details: { title: "Back in a session that was handed off" },
      },
    };
  });

  pi.on("session_shutdown", () => outgoing?.stop());

  async function askLate(
    link: Link,
    question: string | undefined,
    ctx: ExtensionContext,
    signal: AbortSignal | undefined,
  ): Promise<Answer> {
    if (!question?.trim()) throw new Error("ask needs a message.");
    const copy = copySession(link.sessionFile);
    outgoing = reopen(link, copy, ctx);
    try {
      return await outgoing.ask(
        `${introduction}\n\n${lateQuestionPrompt(question)}`,
        signal,
      );
    } finally {
      await outgoing?.stop();
      outgoing = undefined;
      deleteCopy(copy);
    }
  }

  pi.registerTool({
    name: "handoff",
    label: "Handoff",
    description:
      "Hand this session off to a fresh one, which can question it. Started by the user with /handoff, or by you with start if they launched Pi with --handoff-allow. Outgoing session: ready. New session: request, then reply until confirmed, then finish. After that, ask is a last resort: it makes the previous session reread its whole context, so look in the files and in its log first.",
    parameters: Type.Object({
      action: StringEnum([
        "start",
        "ready",
        "request",
        "reply",
        "finish",
        "ask",
      ] as const),
      message: Type.Optional(
        Type.String({
          description:
            "start: optional focus for the new session; request: what you have read and done; reply: your understanding and questions; ask: one question that stands on its own",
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
        const previous = findLink(ctx.sessionManager);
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

      let link = findLink(ctx.sessionManager);
      if (!link) throw new Error("There is no previous session to talk to.");
      if (action === "ask") {
        if (!link.finished)
          throw new Error(
            "The handoff is still going on: use request or reply.",
          );
        const answer = await askLate(link, message, ctx, signal);
        return {
          content: [{ type: "text", text: answer.text }],
          details: {
            usage: answer.usage,
            summary: "The previous session answered",
          },
        };
      }
      if (link.finished)
        throw new Error(
          `The handoff is finished. Look in the files first, then in the previous session's log: ${link.sessionFile}. If neither has it, use action ask.`,
        );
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
          content: [
            {
              type: "text",
              text: `Handoff finished. If you miss something later, look in the files first, then in the previous session's log: ${link.sessionFile}`,
            },
          ],
          details: { summary: "Handoff finished" },
        };
      }

      if (!message?.trim()) throw new Error(`${action} needs a message.`);
      if (!link.copy || !matchesOriginal(link.copy, link.sessionFile)) {
        await outgoing?.stop();
        outgoing = undefined;
        if (link.copy) deleteCopy(link.copy);
        link = {
          ...link,
          copy: copySession(link.sessionFile),
          introduced: false,
        };
        pi.appendEntry(ENTRY_TYPE, link);
      }
      outgoing ??= reopen(link, link.copy!, ctx);
      const question =
        action === "request"
          ? requestPrompt(message, link.focus)
          : replyPrompt(message);
      const answer = await outgoing.ask(
        link.introduced ? question : `${introduction}\n\n${question}`,
        signal,
      );
      link = { ...link, introduced: true };
      const rejects = action === "reply" && rejectsUnderstanding(answer.text);
      // It can hold up the finish only once, so that two sessions that disagree don't go on forever.
      if (action === "reply" && !link.confirmed)
        link =
          rejects && !link.rejected
            ? { ...link, rejected: true }
            : { ...link, confirmed: true };
      pi.appendEntry(ENTRY_TYPE, link);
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

function reopen(
  link: Link,
  copy: SessionCopy,
  ctx: ExtensionContext,
): OutgoingSession {
  return new OutgoingSession({
    ...link,
    sessionFile: copy.file,
    cwd: ctx.cwd,
    extraArgs: [
      ...launchArgs(process.argv.slice(2)),
      ctx.isProjectTrusted() ? "--approve" : "--no-approve",
    ],
  });
}

/** Both sessions stay on disk, but leaving stops a running agent, and a session without an answer isn't saved yet. */
async function confirmLeaving(ctx: ExtensionCommandContext): Promise<boolean> {
  if (!existsSync(ctx.sessionManager.getSessionFile() ?? "")) {
    ctx.ui.notify(
      "Wait for the first answer, so this session is saved.",
      "warning",
    );
    return false;
  }
  return (
    ctx.isIdle() ||
    ctx.ui.confirm(
      "Leave this session?",
      "The agent is still working. Leaving stops it.",
    )
  );
}

async function runCommands(
  session: ReplacedSessionContext,
  commands: string[],
): Promise<void> {
  for (const command of commands) {
    session.ui.notify(`Running ${command}`, "info");
    // A failed command must not stop the rest; an error thrown while Pi switches would close it.
    try {
      await session.sendUserMessage(command, {
        expandPromptTemplates: true,
        deliverAs: "followUp",
      });
    } catch (error) {
      session.ui.notify(`${command} failed: ${error}`, "warning");
    }
  }
}

/** The latest session this one was handed off to. Forks of this session have the same parent, but no link to it. */
async function findNextSession(
  ctx: ExtensionContext,
): Promise<{ file: string; link: Link } | undefined> {
  const file = ctx.sessionManager.getSessionFile();
  const sessions = await SessionManager.list(
    ctx.cwd,
    ctx.sessionManager.getSessionDir(),
  );
  const children = sessions
    .filter(({ parentSessionPath }) => file && parentSessionPath === file)
    .sort((a, b) => b.created.getTime() - a.created.getTime());
  for (const { path } of children) {
    const link = findLink(SessionManager.open(path));
    if (link && link.sessionFile === file) return { file: path, link };
  }
  return undefined;
}

/** A fork copies the mark, but was not handed off itself. */
function wasHandedOff(ctx: ExtensionContext): boolean {
  const entry = ctx.sessionManager
    .getBranch()
    .findLast(
      (entry) =>
        entry.type === "custom" && entry.customType === HANDED_OFF_TYPE,
    );
  if (entry?.type !== "custom") return false;
  const { handedOff, sessionId } = entry.data as {
    handedOff: boolean;
    sessionId?: string;
  };
  return handedOff && sessionId === ctx.sessionManager.getSessionId();
}

/** An unnamed session goes by its first message, as in /resume. */
function getSessionName(ctx: ExtensionContext): string {
  return (
    ctx.sessionManager.getSessionName() ?? getFirstUserMessage(ctx) ?? "Handoff"
  );
}

/** "Name" is followed by "Name (2)", then "Name (3)". */
function buildNextSessionName(name: string): string {
  const [, base, number] = name.match(/^(.*?)(?: \((\d+)\))?$/s)!;
  return `${base} (${Number(number ?? 1) + 1})`;
}

function getFirstUserMessage(ctx: ExtensionContext): string | undefined {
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

function findLink(
  sessionManager: ExtensionContext["sessionManager"],
): Link | undefined {
  const entry = sessionManager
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
