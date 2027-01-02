import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { callHandoff, TestPi, until } from "./harness.js";

const SECRET = "the old session's secret";

let pi: TestPi;

beforeEach(async () => {
  pi = new TestPi();
  await pi.prompt(SECRET);
});

afterEach(() => pi.dispose());

describe("wrapping up", () => {
  it("stays in the session until the agent is ready", async () => {
    const before = await pi.state();

    await pi.prompt("/handoff");

    // The agent was asked to wrap up, in the same session.
    expect((await pi.state()).sessionFile).toBe(before.sessionFile);
    expect(JSON.stringify(await pi.messages())).toContain("Wrap up now");
  });

  it("still wraps up when the user interrupts a busy agent", async () => {
    const run = async (command: object) => {
      const settled = pi.nextEvent((event) => event.type === "agent_settled");
      await pi.command(command);
      await settled;
    };
    await pi.command({ type: "prompt", message: "HANG" });
    // This returns only once the agent is idle.
    const started = pi.command({ type: "prompt", message: "/handoff" });
    await until(() => pi.footer()?.includes("Wrapping up") ?? false);

    // Escape drops what is queued for the agent, and then interrupts it.
    await pi.command({ type: "clear_queue" });
    await run({ type: "abort" });
    await started;

    await until(async () =>
      JSON.stringify(await pi.messages()).includes("Wrap up now"),
    );
  });

  it("doesn't wrap up a session that the user leaves before the agent is idle", async () => {
    const leaveWith = async (command: object) => {
      const { sessionFile } = await pi.state();
      await pi.command({ type: "prompt", message: "/test-slow-shutdown" });
      await pi.command({ type: "prompt", message: "HANG" });
      const started = pi.command({ type: "prompt", message: "/handoff" });
      await until(() => pi.footer()?.includes("Wrapping up") ?? false);
      await pi.command(command);
      await started;
      expect((await pi.state()).sessionFile).not.toBe(sessionFile);
      return readFileSync(sessionFile, "utf8");
    };

    expect(await leaveWith({ type: "clone" })).not.toContain("Wrap up now");
    expect(await leaveWith({ type: "new_session" })).not.toContain(
      "Wrap up now",
    );
  });

  it("refuses a handoff the user didn't start", async () => {
    const before = await pi.state();

    const result = await pi.handoff({ action: "ready" });

    expect(result.isError).toBe(true);
    expect((await pi.state()).sessionFile).toBe(before.sessionFile);
  });

  it("stays when the user says something before the switch", async () => {
    await pi.prompt("/handoff");
    const before = await pi.state();

    // The user's message is already waiting when the agent says it is ready.
    const queue = (message: string) =>
      pi.command({ type: "prompt", message, streamingBehavior: "followUp" });
    await pi.command({ type: "prompt", message: "SLOW" });
    await queue(callHandoff({ action: "ready" }));
    await queue("Wait, not yet");
    await until(async () =>
      JSON.stringify((await pi.messages()).slice(-2)).includes("not yet"),
    );
    await until(async () => !(await pi.state()).isStreaming);

    expect((await pi.state()).sessionFile).toBe(before.sessionFile);

    // The handoff is still on, and goes ahead once the agent is ready again.
    await pi.finishSwitch();
    expect((await pi.state()).sessionFile).not.toBe(before.sessionFile);
  });

  /** Interrupts a run, and returns what the extension then tells the user. */
  async function interrupt(): Promise<string> {
    const notice = pi.nextEvent((event) => event.method === "notify");
    await pi.command({ type: "prompt", message: "HANG" });
    await pi.command({ type: "abort" });
    return (await notice).message;
  }

  it("keeps the handoff when the user interrupts the wrap-up, and says so each time", async () => {
    const stillActive =
      "The handoff is still active. Send a message to go on, or use /handoff cancel.";
    await pi.prompt("/handoff");
    const before = await pi.state();

    expect(await interrupt()).toBe(stillActive);
    expect(await interrupt()).toBe(stillActive);
    expect(pi.footer()).toBe("Handoff: Wrapping up... 🤝 ");

    await pi.prompt("Go on");
    expect((await pi.state()).sessionFile).toBe(before.sessionFile);
    await pi.finishSwitch();
    expect((await pi.state()).sessionFile).not.toBe(before.sessionFile);
  });

  it("can be cancelled after the user interrupts the wrap-up", async () => {
    await pi.prompt("/handoff");
    await interrupt();

    await pi.command({ type: "prompt", message: "/handoff cancel" });

    expect(pi.footer()).toBeUndefined();
    expect((await pi.handoff({ action: "ready" })).isError).toBe(true);
  });

  it("stays when the user interrupts before the switch", async () => {
    await pi.prompt("/handoff");
    const before = await pi.state();

    // The agent says it is ready, and is still busy with something else.
    const busy = pi.nextEvent(
      (event) =>
        event.type === "tool_execution_start" && event.toolName === "bash",
    );
    await pi.command({
      type: "prompt",
      message: `${callHandoff({ action: "ready" })}\nCALL bash {"command":"sleep 20"}`,
    });
    await busy;
    const settled = pi.nextEvent((event) => event.type === "agent_settled");
    await pi.command({ type: "abort" });
    await settled;
    // Whatever the interrupted run set off has happened once Pi has answered another prompt.
    await pi.prompt("Hello");

    expect((await pi.state()).sessionFile).toBe(before.sessionFile);
  });

  const compactions = (sessionFile: string) =>
    readFileSync(sessionFile, "utf8").match(/"type":"compaction"/g) ?? [];

  it("holds off automatic compaction", async () => {
    const { sessionFile } = await pi.state();

    await pi.prompt("/handoff");
    await pi.prompt("FULL");
    expect(compactions(sessionFile)).toHaveLength(0);

    // Sanity check: without the handoff, the same message does compact.
    await pi.command({ type: "prompt", message: "/handoff cancel" });
    await pi.prompt("FULL");
    await until(() => compactions(sessionFile).length > 0);
  });

  it("still holds it off after the user interrupts the wrap-up", async () => {
    const { sessionFile } = await pi.state();

    await pi.prompt("/handoff");
    await interrupt();
    await pi.prompt("FULL");

    expect(compactions(sessionFile)).toHaveLength(0);
  });

  it("refuses to switch after the user cancels", async () => {
    await pi.prompt("/handoff");
    await pi.command({ type: "prompt", message: "/handoff cancel" });

    expect((await pi.handoff({ action: "ready" })).isError).toBe(true);
  });
});

describe("switching", () => {
  it("starts a fresh session linked to the old one", async () => {
    const before = await pi.state();

    await pi.switchSession();

    // Nothing of the old conversation comes along, but its file is recorded.
    const { sessionFile } = await pi.state();
    const contents = (await pi.messages()).map(({ content }) => content);
    expect(JSON.stringify(contents)).not.toContain(SECRET);
    const header = JSON.parse(
      readFileSync(sessionFile, "utf8").split("\n")[0]!,
    );
    expect(header.parentSession).toBe(before.sessionFile);
  });

  it("keeps the model and thinking level picked during the session", async () => {
    await pi.command({
      type: "set_model",
      provider: "scripted",
      modelId: "default",
    });

    await pi.command({ type: "set_thinking_level", level: "high" });
    // Sanity check: the level differs from the one Pi started with.
    expect((await pi.state()).thinkingLevel).toBe("high");

    await pi.switchSession();

    expect(await pi.state()).toMatchObject({
      model: { id: "default" },
      thinkingLevel: "high",
    });
  });

  it("stays when another extension refuses the switch", async () => {
    const { sessionFile } = await pi.state();
    await pi.prompt("/handoff");
    await pi.command({ type: "prompt", message: "/test-refuse" });
    const cancelled = pi.nextEvent(
      (event) =>
        event.method === "notify" && event.message === "Handoff cancelled.",
    );

    await pi.handoff({ action: "ready" });
    await cancelled;

    // It doesn't take itself for a session that was handed off.
    expect((await pi.state()).sessionFile).toBe(sessionFile);
    expect(pi.footer()).toBeUndefined();
  });

  it("runs the commands the old session asks for", async () => {
    await pi.switchSession("", ["/test-name successor"]);

    expect((await pi.state()).sessionName).toBe("successor");
  });

  it("still briefs the new session when a command starts a run", async () => {
    await pi.switchSession("", ["/test-run"]);

    await until(async () =>
      JSON.stringify(await pi.messages()).includes("You are taking over"),
    );
  });

  it("names the new session after the old one", async () => {
    // An unnamed session goes by its first message.
    await pi.switchSession();
    expect((await pi.state()).sessionName).toBe(`${SECRET}-2`);

    // The number goes up from there.
    await pi.handoff({ action: "reply", message: "Right?" });
    await pi.handoff({ action: "finish" });
    await pi.switchSession();
    expect((await pi.state()).sessionName).toBe(`${SECRET}-3`);
  });

  it("passes the user's focus to the new session", async () => {
    await pi.switchSession("the login bug");

    expect(JSON.stringify(await pi.messages())).toContain("the login bug");
  });
});

describe("the exchange", () => {
  let old: string;

  beforeEach(async () => {
    old = (await pi.state()).sessionFile;
    await pi.switchSession();
  });

  /** The last message the old session was sent. */
  const lastQuestion = () =>
    readFileSync(pi.copies()[0]!, "utf8")
      .split("\n")
      .findLast((line) => line.includes('"role":"user"'));

  it("answers from the old session's context", async () => {
    const result = await pi.handoff({ action: "request", message: "Hello" });

    expect(result).toMatchObject({ isError: false });
    expect(result.text).toContain(SECRET);
  });

  it("continues one conversation across calls", async () => {
    const count = (text: string) => Number(text.match(/\((\d+) in all\)/)![1]);
    const first = await pi.handoff({ action: "request", message: "Hello" });
    const second = await pi.handoff({ action: "reply", message: "Right?" });

    expect(count(second.text)).toBe(count(first.text) + 1);
  });

  it("keeps the old session from changing files", async () => {
    const result = await pi.handoff({
      action: "reply",
      message: 'CALL write {"path":"new.txt","content":"x"}',
    });

    expect(result.text).toContain("read-only");
    expect(existsSync(join(pi.cwd, "new.txt"))).toBe(false);
  });

  it("tells an old session that replies through the tool that nothing was sent", async () => {
    const result = await pi.handoff({
      action: "reply",
      message: 'CALL handoff {"action":"reply","message":"My answer"}',
    });

    expect(result.text).toContain("nothing was sent");
  });

  it("leaves the old session's file as it was", async () => {
    const { parentSession } = JSON.parse(
      readFileSync((await pi.state()).sessionFile, "utf8").split("\n")[0]!,
    );
    const before = readFileSync(parentSession, "utf8");

    // A whole exchange, which the old session's process saves as it goes.
    await pi.handoff({ action: "request", message: "Hello" });
    await pi.handoff({ action: "reply", message: "Right?" });
    await pi.handoff({ action: "finish" });

    expect(readFileSync(parentSession, "utf8")).toBe(before);
  });

  it("lets the old session read files", async () => {
    const file = (await pi.state()).sessionFile;

    const result = await pi.handoff({
      action: "reply",
      message: `CALL read {"path":"${file}","limit":1}`,
    });

    expect(result.text).toContain("parentSession");
  });

  it("delivers a reply that starts with a slash command", async () => {
    const result = await pi.handoff({
      action: "reply",
      message: "/test-name x",
    });

    expect(result.text).toContain(SECRET);
  });

  it("requires a message", async () => {
    expect((await pi.handoff({ action: "request" })).isError).toBe(true);
  });

  it("reports the old session's failure", async () => {
    const result = await pi.handoff({ action: "reply", message: "FAIL" });

    expect(result.isError).toBe(true);
    expect(result.text).toContain("scripted failure");
  });

  it("works again after the user interrupts it", async () => {
    // Interrupt while the old session is still answering.
    await pi.command({
      type: "prompt",
      message: callHandoff({ action: "reply", message: "HANG" }),
    });
    await until(() => pi.outgoingPids().length > 0);
    await pi.command({ type: "abort" });
    await until(() => pi.outgoingPids().length === 0);

    const result = await pi.handoff({ action: "reply", message: "Again" });

    expect(result.text).toContain(SECRET);
    // It was never told who is asking, so the introduction comes with this message.
    expect(lastQuestion()).toContain("I am the new session");
  });

  it("introduces itself to the old session once", async () => {
    await pi.handoff({ action: "request", message: "Hello" });
    const first = lastQuestion();
    await pi.handoff({ action: "reply", message: "Right?" });

    expect(first).toContain("I am the new session");
    expect(lastQuestion()).not.toContain("I am the new session");
  });

  it("keeps the old session's full context when that is nearly full", async () => {
    await pi.handoff({ action: "request", message: "Hello" });
    await pi.handoff({ action: "reply", message: "FULL" });
    await pi.handoff({ action: "reply", message: "Right?" });

    expect(readFileSync(pi.copies()[0]!, "utf8")).not.toContain(
      '"type":"compaction"',
    );
  });

  it("goes on when the copy of the old session is gone", async () => {
    await pi.handoff({ action: "request", message: "Hello" });
    rmSync(pi.copies()[0]!);

    const result = await pi.handoff({ action: "reply", message: "Right?" });

    expect(result.text).toContain(SECRET);
    expect(lastQuestion()).toContain("I am the new session");
  });

  it("goes on when the user deletes the old session", async () => {
    await pi.handoff({ action: "request", message: "Hello" });
    rmSync(old);

    const result = await pi.handoff({ action: "reply", message: "Right?" });

    expect(result.text).toContain(SECRET);
  });

  it("works after a reload", async () => {
    await pi.handoff({ action: "request", message: "Hello" });
    await pi.command({ type: "prompt", message: "/test-reload" });
    // The reload closes the old session's process; the next call reopens it.
    await until(() => pi.outgoingPids().length === 0);

    const result = await pi.handoff({ action: "reply", message: "Again" });

    expect(result.text).toContain(SECRET);
  });
});

describe("finishing", () => {
  beforeEach(async () => {
    await pi.switchSession("first focus");
    await pi.handoff({ action: "request", message: "Hello" });
  });

  it("requires a read-back first", async () => {
    const early = await pi.handoff({ action: "finish" });
    await pi.handoff({ action: "reply", message: "Right?" });
    const late = await pi.handoff({ action: "finish" });
    // The reminder is the last thing before the report.
    expect(late.text.split("\n").at(-1)).toContain(
      "Did you follow the onboarding process correctly?",
    );

    expect([early.isError, late.isError]).toEqual([true, false]);
  });

  it("requires one more read-back when the old session doesn't confirm", async () => {
    await pi.handoff({ action: "reply", message: "SAY Not confirmed: no" });
    const early = await pi.handoff({ action: "finish" });

    // It holds up the finish only once, even if it still disagrees.
    await pi.handoff({ action: "reply", message: "SAY Not confirmed: no" });
    const late = await pi.handoff({ action: "finish" });

    expect([early.isError, late.isError]).toEqual([true, false]);
  });

  it("closes the old session's process", async () => {
    // Sanity check: it is running.
    expect(pi.outgoingPids()).toHaveLength(1);

    await pi.handoff({ action: "reply", message: "Right?" });
    await pi.handoff({ action: "finish" });

    await until(() => pi.outgoingPids().length === 0);
    // Its copy of the session is deleted too.
    expect(pi.copies()).toHaveLength(0);
  });

  it("ends the exchange", async () => {
    await pi.handoff({ action: "reply", message: "Right?" });
    await pi.handoff({ action: "finish" });

    const result = await pi.handoff({ action: "reply", message: "Hello?" });

    expect(result.isError).toBe(true);
  });

  it("lets the new session hand off in turn", async () => {
    await pi.handoff({ action: "reply", message: "Right?" });
    await pi.handoff({ action: "finish" });
    await pi.switchSession("second focus");

    // The answer comes from the second session, whose first message was its kickoff.
    const result = await pi.handoff({ action: "request", message: "Hello" });

    expect(result.text).toContain("first focus");
    expect(result.text).not.toContain(SECRET);
  });
});

describe("going back", () => {
  const go = (where: string) =>
    pi.command({ type: "prompt", message: `/handoff ${where}` });
  let old: string;

  beforeEach(async () => {
    old = (await pi.state()).sessionFile;
    await pi.switchSession("", ["/test-name successor"]);
  });

  it("goes to the previous session and returns", async () => {
    const { sessionFile } = await pi.state();
    expect(pi.footer()).toBe("Handoff: Taking over... 🤝 ");

    await go("back");
    expect((await pi.state()).sessionFile).toBe(old);
    expect(pi.footer()).toBe("Handoff: Done · /handoff next 🤝 ");

    await go("next");
    expect((await pi.state()).sessionFile).toBe(sessionFile);
    expect(pi.footer()).toBe("Handoff: Taking over... 🤝 ");
  });

  it("picks up an unfinished handoff on return", async () => {
    await pi.handoff({ action: "request", message: "Hello" });
    await go("back");
    await go("next");

    const result = await pi.handoff({ action: "reply", message: "Right?" });

    expect(result).toMatchObject({ isError: false });
    expect(result.text).toContain(SECRET);
  });

  it("tells the old session once that a newer one took over", async () => {
    const { sessionFile } = await pi.state();
    await go("back");
    await pi.prompt("Hello again");
    await pi.prompt("And again");

    const notices = (await pi.messages()).filter(({ content }) =>
      JSON.stringify(content).includes("a newer session has carried on"),
    );
    // The model repeats only the first message, so this is the notice itself.
    expect(notices).toHaveLength(1);
    expect(JSON.stringify(notices)).toContain(sessionFile);
  });

  it("lets the old session work again", async () => {
    await go("back");
    // The scripted model acts on the last message only, which the notice would be.
    await pi.prompt("Hello again");

    await pi.prompt('CALL write {"path":"new.txt","content":"x"}');

    expect(existsSync(join(pi.cwd, "new.txt"))).toBe(true);
  });

  it("asks an old session that has worked since with that work included", async () => {
    await pi.handoff({ action: "request", message: "Hello" });
    await go("back");
    await pi.prompt("Something new");
    await go("next");

    const result = await pi.handoff({ action: "reply", message: "Right?" });

    // Before the reply: the secret, the wrap-up, the ready call, the notice and the new message.
    expect(result.text).toContain("(6 in all)");
  });

  it("runs the setup commands again on return", async () => {
    await go("back");
    await go("next");
    await pi.command({ type: "set_session_name", name: "other" });
    await go("back");
    await go("next");

    expect((await pi.state()).sessionName).toBe("successor");
  });

  it("stops a working agent only when forced", async () => {
    const { sessionFile } = await pi.state();
    await pi.command({ type: "prompt", message: "HANG" });

    await go("back");
    expect(pi.notice()).toContain("use /handoff back --force");
    await go("back --now");
    expect(pi.notice()).toBe("Usage: /handoff back [-f|--force]");
    expect((await pi.state()).sessionFile).toBe(sessionFile);

    await go("back --force");
    expect((await pi.state()).sessionFile).toBe(old);

    // It is told of the newer session first.
    await pi.prompt("Hello");
    await pi.command({ type: "prompt", message: "HANG" });
    await go("next");
    expect(pi.notice()).toContain("use /handoff next --force");
    expect((await pi.state()).sessionFile).toBe(old);
    await go("next -f");
    expect((await pi.state()).sessionFile).toBe(sessionFile);
  });

  it("stays in a new session that isn't saved yet", async () => {
    // The second handoff's new session gets no answer from the model.
    await go("back");
    await pi.prompt("/handoff STALL");
    await pi.command({
      type: "prompt",
      message: callHandoff({ action: "ready" }),
    });
    await until(async () => (await pi.state()).sessionFile !== old);
    const { sessionFile } = await pi.state();

    await go("back");

    expect((await pi.state()).sessionFile).toBe(sessionFile);
  });

  it("treats a fork of the old session as one that wasn't handed off", async () => {
    await go("back");
    await pi.command({ type: "clone" });

    await pi.prompt("Hello from the fork");

    expect(JSON.stringify(await pi.messages())).not.toContain(
      "a newer session has carried on",
    );
  });

  it("does not take a fork of the newer session for the next one", async () => {
    const { sessionFile } = await pi.state();
    await pi.command({ type: "clone" });
    await pi.prompt("Hello from the fork");
    await pi.command({ type: "switch_session", sessionPath: sessionFile });

    await go("next");

    expect((await pi.state()).sessionFile).toBe(sessionFile);
  });

  it("goes to the latest of several handoffs, and not to a fork", async () => {
    const first = await pi.state();
    await go("back");
    await pi.switchSession("", ["/test-name second"]);
    const { sessionFile } = await pi.state();
    // The first one is the last to change.
    await pi.command({
      type: "switch_session",
      sessionPath: first.sessionFile,
    });
    await pi.prompt("Hello again");
    await go("back");
    await pi.command({ type: "clone" });
    await pi.prompt("Hello from the fork");
    await pi.command({ type: "switch_session", sessionPath: old });

    await go("next");

    expect((await pi.state()).sessionFile).toBe(sessionFile);
  });

  it("stays where there is nowhere to go", async () => {
    await go("next");
    expect((await pi.state()).sessionFile).not.toBe(old);

    await go("back");
    await go("back");
    expect((await pi.state()).sessionFile).toBe(old);
  });
});

describe("a late question", () => {
  beforeEach(() => pi.switchSession());

  it("is refused while the handoff is going on", async () => {
    const result = await pi.handoff({ action: "ask", message: "Hello?" });

    expect(result.isError).toBe(true);
  });

  it("is answered from the old session's context, and leaves no process", async () => {
    await pi.handoff({ action: "reply", message: "Right?" });
    await pi.handoff({ action: "finish" });

    const result = await pi.handoff({ action: "ask", message: "Hello?" });

    expect(result).toMatchObject({ isError: false });
    expect(result.text).toContain(SECRET);
    expect(pi.outgoingPids()).toHaveLength(0);
    expect(pi.copies()).toHaveLength(0);
  });
});

describe("starting without the user", () => {
  it("is refused by default", async () => {
    expect((await pi.handoff({ action: "start" })).isError).toBe(true);
    // Nothing is pending either, so the session can't switch.
    expect((await pi.handoff({ action: "ready" })).isError).toBe(true);
  });

  it("is allowed for the session, and the ones that take over from it", async () => {
    await pi.command({
      type: "prompt",
      message: "/handoff agent-driven allow",
    });
    expect(pi.notice()).toContain("may hand off by itself during this session");
    await pi.prompt("Hello");
    await pi.prompt("Hello again");
    // Once is enough.
    expect(await pi.permissionsTold()).toEqual([
      expect.stringContaining("now lets you hand this session off yourself"),
    ]);

    await pi.handoff({ action: "start" });
    await pi.finishSwitch();
    await pi.handoff({ action: "reply", message: "Right?" });
    // The handoff comes first.
    expect(await pi.permissionsTold()).toEqual([]);
    await pi.handoff({ action: "finish" });
    expect((await pi.handoff({ action: "start" })).isError).toBe(false);
    expect(await pi.permissionsTold()).toHaveLength(1);
    await pi.command({ type: "prompt", message: "/handoff cancel" });

    // Both ways between the two sessions, but not in an unrelated one.
    await pi.command({ type: "prompt", message: "/handoff back" });
    // It is told of the newer session first.
    await pi.prompt("Hello");
    expect((await pi.handoff({ action: "start" })).isError).toBe(false);
    await pi.command({ type: "new_session" });
    await pi.prompt("Hello");
    expect((await pi.handoff({ action: "start" })).isError).toBe(true);
    expect(await pi.permissionsTold()).toEqual([]);
  });

  it("stays allowed when the user goes back before the new session has settled", async () => {
    await pi.command({
      type: "prompt",
      message: "/handoff agent-driven allow",
    });
    const { sessionFile } = await pi.state();
    await pi.handoff({
      action: "start",
      message: 'this:\nCALL bash {"command":"sleep 10"}',
    });
    await pi.handoff({ action: "ready" });
    // Its first answer is a command that still runs.
    await until(
      async () =>
        (await pi.state()).sessionFile !== sessionFile &&
        (await pi.messages()).at(-1)?.role === "assistant",
    );
    await pi.command({ type: "prompt", message: "/handoff back --force" });
    expect((await pi.state()).sessionFile).toBe(sessionFile);

    await pi.prompt("Hello");
    expect((await pi.handoff({ action: "start" })).isError).toBe(false);
  });

  it("is allowed one time", async () => {
    const allowOnce = () =>
      pi.command({
        type: "prompt",
        message: "/handoff agent-driven allow-once",
      });
    await allowOnce();
    expect((await pi.handoff({ action: "start" })).isError).toBe(false);
    await pi.command({ type: "prompt", message: "/handoff cancel" });
    await allowOnce();
    await pi.prompt("Hello");
    expect(await pi.permissionsTold()).toEqual([
      expect.stringContaining("one time"),
      expect.stringContaining("one time"),
    ]);
    expect((await pi.handoff({ action: "start" })).isError).toBe(false);
    await pi.command({ type: "prompt", message: "/handoff cancel" });

    const late = await pi.handoff({ action: "start" });
    expect(late.isError).toBe(true);
    expect(late.text).toContain("/handoff agent-driven allow");
    expect((await pi.permissionsTold()).at(-1)).toContain("no longer");
  });

  it("keeps the user's choice on a reload, but not a permission for one time", async () => {
    await pi.command({
      type: "prompt",
      message: "/handoff agent-driven allow",
    });
    await pi.command({ type: "prompt", message: "/test-reload" });
    expect((await pi.handoff({ action: "start" })).isError).toBe(false);
    await pi.command({ type: "prompt", message: "/handoff cancel" });

    await pi.command({ type: "prompt", message: "/handoff agent-driven deny" });
    await pi.command({
      type: "prompt",
      message: "/handoff agent-driven allow-once",
    });
    await pi.command({ type: "prompt", message: "/test-reload" });
    expect((await pi.handoff({ action: "start" })).isError).toBe(true);
  });

  it("shows what is allowed, and lets the user choose", async () => {
    const dialog = pi.answerSelect(
      "allow: Allow the agent to hand off during this session",
    );
    await pi.command({ type: "prompt", message: "/handoff agent-driven" });
    expect((await dialog).title).toBe(
      "The agent may not hand off by itself (by default)",
    );
    await until(() => pi.notice()?.includes("may hand off") ?? false);

    await pi.command({ type: "prompt", message: "/handoff agent-driven on" });
    expect(pi.notice()).toContain("Usage:");
  });

  it("can't be allowed by the agent for the next session", async () => {
    await pi.prompt("/handoff");
    const result = await pi.handoff({
      action: "ready",
      commands: ["/handoff agent-driven allow"],
    });

    expect(result.isError).toBe(true);
  });

  it("is allowed by the settings, until the user says otherwise", async () => {
    await pi.dispose();
    pi = new TestPi([], { "pi-handoff": { agentRequestsAllowed: true } });
    await pi.prompt(SECRET);
    expect(await pi.permissionsTold()).toEqual([
      expect.stringMatching(/^You may hand this session off yourself/),
    ]);
    expect((await pi.handoff({ action: "start" })).isError).toBe(false);
    await pi.command({ type: "prompt", message: "/handoff cancel" });

    await pi.command({ type: "prompt", message: "/handoff agent-driven deny" });
    expect((await pi.handoff({ action: "start" })).isError).toBe(true);
  });

  describe("with --handoff-allow", () => {
    beforeEach(async () => {
      await pi.dispose();
      pi = new TestPi(["--handoff-allow"]);
      await pi.prompt(SECRET);
    });

    it("asks the agent to wrap up", async () => {
      const result = await pi.handoff({ action: "start" });

      expect(result).toMatchObject({ isError: false });
      expect(result.text).toContain("Wrap up now");
    });

    it("switches once the agent is ready", async () => {
      await pi.handoff({ action: "start", message: "the login bug" });
      await pi.finishSwitch();

      // The new session has the focus, and can question the old one.
      expect(JSON.stringify(await pi.messages())).toContain("the login bug");
      const result = await pi.handoff({ action: "request", message: "Hello" });
      expect(result.text).toContain(SECRET);
    });

    it("lets the new session start one only after finishing its own", async () => {
      await pi.handoff({ action: "start" });
      await pi.finishSwitch();
      const early = await pi.handoff({ action: "start" });
      await pi.handoff({ action: "reply", message: "Right?" });
      await pi.handoff({ action: "finish" });
      const late = await pi.handoff({ action: "start" });

      expect([early.isError, late.isError]).toEqual([true, false]);
    });
  });
});
