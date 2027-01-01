import {
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { existsSync } from "node:fs";
import { Type } from "typebox";
import { renderCall, renderPrompt, renderResult } from "./display.js";
import {
  copySession,
  deleteCopy,
  launchArgs,
  matchesOriginal,
  OUTGOING_ENV,
  OutgoingSession,
  type Answer,
  type SessionCopy,
} from "./outgoing.js";
import { HandoffPermission, type Permission } from "./permission.js";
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
import {
  buildNextSessionName,
  findLink,
  findNextSession,
  getSessionName,
  HANDED_OFF_TYPE,
  type Link,
  LINK_TYPE,
  wasHandedOff,
} from "./sessions.js";

const PROMPT_TYPE = "pi-handoff-prompt";
const SWITCH_ARG = "--switch";

type ReplacedSessionContext = Parameters<
  NonNullable<
    NonNullable<
      Parameters<ExtensionCommandContext["switchSession"]>[1]
    >["withSession"]
  >
>[0];

export default function piHandoff(pi: ExtensionAPI): void {
  const isOutgoing = process.env[OUTGOING_ENV] === "1";
  let pending:
    | {
        focus: string;
        /** The agent has been told to wrap up. Before that, it may still be busy with something else. */
        wrappingUp: boolean;
        ready: boolean;
        commands: string[];
      }
    | undefined;
  let outgoing: OutgoingSession | undefined;
  const permission = new HandoffPermission(pi);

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
        ? "Handoff: Wrapping up... 🤝 "
        : link && !link.finished
          ? "Handoff: Taking over... 🤝 "
          : wasHandedOff(ctx)
            ? "Handoff: Done · /handoff next 🤝 "
            : undefined,
    );
  }

  pi.registerCommand("handoff", {
    description:
      "[focus] | agent-driven | back | cancel | next: hand off to a fresh session, or move between sessions",
    getArgumentCompletions: suggestArguments,
    handler: async (args, ctx) => {
      if (isOutgoing) return;
      if (args.trim() === SWITCH_ARG) {
        if (pending?.ready) await switchSession(ctx);
        return;
      }
      const [agentDriven, choice] =
        /^agent-driven(?:\s+(.*))?$/s.exec(args.trim()) ?? [];
      if (agentDriven) return setPermission(choice, ctx);
      const [, where, flag] =
        /^(back|next)(?:\s+(-\S*))?$/.exec(args.trim()) ?? [];
      if (where) {
        if (flag && flag !== "-f" && flag !== "--force") {
          ctx.ui.notify(`Usage: /handoff ${where} [-f|--force]`, "error");
          return;
        }
        return where === "back"
          ? goBack(ctx, Boolean(flag))
          : goToNext(ctx, Boolean(flag));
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
      const started = {
        focus: args.trim(),
        wrappingUp: false,
        ready: false,
        commands: [],
      };
      pending = started;
      showStatus(ctx);
      // Not queued for a busy agent: Escape would drop it without a word.
      await ctx.waitForIdle();
      // The user has cancelled, started again or left the session in the meantime.
      if (pending !== started) return;
      started.wrappingUp = true;
      pi.sendMessage(
        {
          customType: PROMPT_TYPE,
          content: wrapUpPrompt(started.focus),
          display: true,
          details: { title: "Handoff: Wrapping up this session..." },
        },
        { deliverAs: "followUp", triggerTurn: true },
      );
    },
  });

  async function setPermission(
    choice: string | undefined,
    ctx: ExtensionCommandContext,
  ): Promise<void> {
    const picked =
      choice ??
      (await ctx.ui.select(
        permission.describe(),
        PERMISSION_OPTIONS.map(
          ({ name, description }) => `${name}: ${description}`,
        ),
      ));
    if (picked === undefined) return;
    const option = PERMISSION_OPTIONS.find(
      ({ name }) => name === picked.split(":")[0],
    );
    if (option) ctx.ui.notify(permission.set(option.permission));
    else
      ctx.ui.notify(
        "Usage: /handoff agent-driven allow|allow-once|deny",
        "error",
      );
  }

  async function goBack(
    ctx: ExtensionCommandContext,
    isForced: boolean,
  ): Promise<void> {
    const link = findLink(ctx.sessionManager);
    if (!link)
      return ctx.ui.notify(
        "This session didn't come from a handoff.",
        "warning",
      );
    if (!existsSync(link.sessionFile))
      return ctx.ui.notify("The previous session has been deleted.", "error");
    if (canLeave(ctx, "back", isForced))
      await permission.carryOver(() => ctx.switchSession(link.sessionFile));
  }

  async function goToNext(
    ctx: ExtensionCommandContext,
    isForced: boolean,
  ): Promise<void> {
    const next = await findNextSession(ctx);
    if (!next)
      return ctx.ui.notify("No newer session came from this one.", "warning");
    if (!canLeave(ctx, "next", isForced)) return;
    await permission.carryOver(() =>
      ctx.switchSession(next.file, {
        withSession: (replaced) =>
          runCommands(replaced, next.link.commands ?? []),
      }),
    );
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
    const result = await permission.carryOver(() =>
      ctx.newSession({
        parentSession: link.sessionFile,
        setup: async (manager) => {
          manager.appendCustomEntry(LINK_TYPE, link);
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
      }),
    );
    if (result.cancelled) {
      pi.appendEntry(HANDED_OFF_TYPE, { handedOff: false });
      showStatus(ctx);
      ctx.ui.notify("Handoff cancelled.", "warning");
    }
  }

  // Only a command can replace the session, so the ready call ends the run and this starts the command.
  pi.on("agent_settled", ({ aborted }, ctx) => {
    // Escape only stops the agent. Before the wrap-up, nothing needs saying: it follows by itself.
    if (aborted && pending) {
      pending.ready = false;
      if (pending.wrappingUp)
        ctx.ui.notify(
          "The handoff is still active. Send a message to go on, or use /handoff cancel.",
          "warning",
        );
    }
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
    permission.startSession(reason, ctx);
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
  pi.on("before_agent_start", async (_event, ctx) => {
    if (isOutgoing || toldOfReturn || !wasHandedOff(ctx)) return;
    toldOfReturn = true;
    const next = await findNextSession(ctx);
    // It is gone when it was deleted, or closed before it was saved. Then this session is the current one.
    if (!next) return;
    return {
      message: {
        customType: PROMPT_TYPE,
        content: returnedPrompt(next.file),
        display: true,
        details: { title: "Back in a session that was handed off" },
      },
    };
  });

  // Not during a handoff, when it could not start another one anyway.
  pi.on("before_agent_start", (_event, ctx) => {
    const link = findLink(ctx.sessionManager);
    if (isOutgoing || pending || (link && !link.finished)) return;
    const message = permission.createMessage(ctx);
    return message && { message };
  });

  // Leaving the session drops its handoff. Pi interrupts the agent next, and the wrap-up must not start on that.
  const dropPending = (_event: unknown, ctx: ExtensionContext) => {
    pending = undefined;
    showStatus(ctx);
  };
  pi.on("session_before_switch", dropPending);
  pi.on("session_before_fork", dropPending);

  pi.on("session_shutdown", () => outgoing?.stop());

  async function askLateQuestion(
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
      "Hand this session off to a fresh one, which can question it. The user can type /handoff at any time, with nothing to prepare: you then get the steps for wrapping up, and the switch waits until you call ready. Begin one yourself, with start, only once a message says that you may: the user allows it with /handoff agent-driven, not in words. You get the same steps. New session: request, then reply until confirmed, then finish. After that, ask is a last resort: it makes the previous session reread its whole context, so look in the files and in its log first.",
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
        if (permission.current === "denied")
          throw new Error(
            "The user has not allowed you to start a handoff. They can type /handoff, or let you with /handoff agent-driven allow. Do not retry; tell the user.",
          );
        if (!ctx.sessionManager.getSessionFile())
          throw new Error("This session is not saved to disk.");
        const previous = findLink(ctx.sessionManager);
        if (previous && !previous.finished)
          throw new Error("Finish the handoff you are receiving first.");
        permission.use();
        const focus = message?.trim() ?? "";
        pending = { focus, wrappingUp: true, ready: false, commands: [] };
        showStatus(ctx);
        return {
          content: [{ type: "text", text: wrapUpPrompt(focus) }],
          details: { summary: "Wrapping up this session" },
        };
      }

      if (action === "ready") {
        if (!pending) throw new Error("No handoff has been started.");
        // Only the user may give this permission.
        if (commands?.some((command) => /^\/handoff(\s|$)/.test(command)))
          throw new Error(
            "Leave /handoff out of the commands. If the user lets you hand off yourself, the new session may as well.",
          );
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
        const answer = await askLateQuestion(link, message, ctx, signal);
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
        pi.appendEntry(LINK_TYPE, {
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
        pi.appendEntry(LINK_TYPE, link);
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
      pi.appendEntry(LINK_TYPE, link);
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

const PERMISSION_OPTIONS: {
  name: string;
  permission: Permission;
  description: string;
}[] = [
  {
    name: "allow",
    permission: "allowed",
    description: "Allow the agent to hand off during this session",
  },
  {
    name: "allow-once",
    permission: "once",
    description: "Allow the agent to hand off one time",
  },
  {
    name: "deny",
    permission: "denied",
    description: "Do not allow the agent to hand off during this session",
  },
];

/**
 * With no prefix, Enter closes the menu on the first item, so "(no focus)" keeps
 * `/handoff ` + Enter from starting the wrong option. Once text is typed, offer
 * only the remaining options: an exact option must run on Enter, and anything
 * else is a focus.
 */
export function suggestArguments(prefix: string) {
  const choices = PERMISSION_OPTIONS.map(({ name, description }) => ({
    value: `agent-driven ${name}`,
    label: name,
    description,
  }));
  if (prefix.startsWith("agent-driven "))
    return choices.some(({ value }) => value === prefix)
      ? []
      : choices.filter(({ value }) => value.startsWith(prefix));
  // Only once a dash is typed, so that Enter after "back " does not pick it.
  const [, where] = /^(back|next) -/.exec(prefix) ?? [];
  if (where) {
    const value = `${where} --force`;
    return value !== prefix && value.startsWith(prefix)
      ? [
          {
            value,
            label: "--force",
            description: "Leave even if the agent is working, which stops it",
          },
        ]
      : [];
  }
  const options = [
    {
      value: "",
      label: "(no focus)",
      description: "Hand off without a focus, or type one",
    },
    {
      value: "agent-driven",
      label: "agent-driven",
      description: "Control whether the agent may hand off on its own",
    },
    {
      value: "back",
      label: "back",
      description: "Go to the previous session",
    },
    {
      value: "cancel",
      label: "cancel",
      description: "Stop a handoff before the switch",
    },
    {
      value: "next",
      label: "next",
      description: "Return to the newer session",
    },
  ];
  if (!prefix) return options;
  return options.filter(
    ({ value }) => value && value !== prefix && value.startsWith(prefix),
  );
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
function canLeave(
  ctx: ExtensionCommandContext,
  where: "back" | "next",
  isForced: boolean,
): boolean {
  const problem = !existsSync(ctx.sessionManager.getSessionFile() ?? "")
    ? "Wait for the first answer, so this session is saved."
    : !isForced && !ctx.isIdle()
      ? `The agent is still working, and leaving stops it. Wait until it is done, or use /handoff ${where} --force.`
      : undefined;
  if (problem) ctx.ui.notify(problem, "warning");
  return !problem;
}

async function runCommands(
  session: ReplacedSessionContext,
  commands: string[],
): Promise<void> {
  for (const command of commands) {
    session.ui.notify(`Running ${command}...`, "info");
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
