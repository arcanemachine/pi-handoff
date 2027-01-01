import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const piCli = join(
  dirname(
    fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")),
  ),
  "cli.js",
);

export interface ToolResult {
  text: string;
  isError: boolean;
}

/** A real Pi process with only this extension and the scripted model, in directories of its own. */
export class TestPi {
  readonly root = realpathSync(mkdtempSync(join(tmpdir(), "pi-handoff-test-")));
  readonly cwd = join(this.root, "project");
  private readonly child: ChildProcess;
  private readonly events: any[] = [];
  private listeners: (() => void)[] = [];
  private nextId = 0;
  private stderr = "";

  constructor(flags: string[] = [], settings: object = {}) {
    mkdirSync(this.cwd);
    // Lets a session as short as a test's be compacted.
    mkdirSync(join(this.root, "agent"));
    writeFileSync(
      join(this.root, "agent", "settings.json"),
      JSON.stringify({ compaction: { keepRecentTokens: 1 }, ...settings }),
    );
    const { PI_HANDOFF_OUTGOING: _, ...env } = process.env;
    this.child = spawn(
      process.execPath,
      [
        piCli,
        ...["--mode", "rpc", "--offline", "-ne"],
        ...["-e", join(here, "../src/index.ts")],
        ...["-e", join(here, "scripted-provider.ts")],
        ...["--model", "scripted/chosen"],
        ...flags,
      ],
      {
        cwd: this.cwd,
        env: {
          ...env,
          PI_CODING_AGENT_DIR: join(this.root, "agent"),
          TMPDIR: this.root,
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    this.child.stderr!.on("data", (data) => (this.stderr += data));
    let buffer = "";
    this.child.stdout!.setEncoding("utf8").on("data", (chunk) => {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop()!;
      this.events.push(...lines.filter(Boolean).map((l) => JSON.parse(l)));
      for (const listener of this.listeners) listener();
    });
  }

  async command(command: object): Promise<any> {
    const id = `test-${this.nextId++}`;
    this.child.stdin!.write(`${JSON.stringify({ id, ...command })}\n`);
    const response = await this.waitFor(
      (event) => event.type === "response" && event.id === id,
      0,
    );
    if (!response.success) throw new Error(response.error);
    return response.data;
  }

  /** Sends a prompt and waits until the run it starts has ended. */
  async prompt(message: string): Promise<void> {
    const from = this.events.length;
    await this.command({ type: "prompt", message });
    await this.waitFor((event) => event.type === "agent_settled", from);
  }

  /** Has the model call the handoff tool, and returns what the tool gave back. */
  async handoff(args: object): Promise<ToolResult> {
    const from = this.events.length;
    await this.command({ type: "prompt", message: callHandoff(args) });
    const end = await this.waitFor(
      (event) => event.type === "tool_execution_end",
      from,
    );
    await this.waitFor((event) => event.type === "agent_settled", from);
    return { text: end.result.content[0].text, isError: end.isError };
  }

  /** Runs the whole switch, up to the new session having had its first message. */
  async switchSession(focus = "", commands: string[] = []): Promise<void> {
    await this.prompt(`/handoff ${focus}`);
    await this.finishSwitch(commands);
  }

  /** Says the old session is ready, and waits for the new one to have had its first message. */
  async finishSwitch(commands: string[] = []): Promise<void> {
    const before = (await this.state()).sessionFile;
    await this.handoff({ action: "ready", commands });
    await until(async () => {
      const state = await this.state();
      return (
        state.sessionFile !== before &&
        !state.isStreaming &&
        (await this.messages()).at(-1)?.role === "assistant"
      );
    });
  }

  state(): Promise<any> {
    return this.command({ type: "get_state" });
  }

  async messages(): Promise<any[]> {
    return (await this.command({ type: "get_messages" })).messages;
  }

  /** The files of the old session's copies that are left. */
  copies(): string[] {
    return readdirSync(this.root)
      .filter((name) => name.startsWith("pi-handoff-"))
      .map((name) => join(this.root, name, "session.jsonl"));
  }

  /** The extension's text in the footer, if it shows any. */
  footer(): string | undefined {
    return this.events.findLast(
      (event) =>
        event.type === "extension_ui_request" &&
        event.method === "setStatus" &&
        event.statusKey === "handoff",
    )?.statusText;
  }

  /** The extension's latest notification. */
  notice(): string | undefined {
    return this.events.findLast(
      (event) =>
        event.type === "extension_ui_request" && event.method === "notify",
    )?.message;
  }

  /** What the agent was told about starting a handoff by itself, in this session. */
  async permissionsTold(): Promise<string[]> {
    return (await this.messages())
      .filter(({ customType }) => customType === "pi-handoff-permission")
      .map(({ content }) => content);
  }

  /** Answers the next selection dialog, and returns it. */
  async answerSelect(value: string): Promise<any> {
    const dialog = await this.nextEvent(
      (event) =>
        event.type === "extension_ui_request" && event.method === "select",
    );
    this.child.stdin!.write(
      `${JSON.stringify({ type: "extension_ui_response", id: dialog.id, value })}\n`,
    );
    return dialog;
  }

  /** Waits for the next event that matches, from now on. */
  nextEvent(match: (event: any) => boolean): Promise<any> {
    return this.waitFor(match, this.events.length);
  }

  /** The hidden Pi processes this one has started. */
  outgoingPids(): string[] {
    try {
      return execFileSync("pgrep", ["-P", String(this.child.pid)])
        .toString()
        .trim()
        .split("\n");
    } catch {
      return [];
    }
  }

  async dispose(): Promise<void> {
    // Pi still writes files while it shuts down, which would bring the folder back.
    const { exitCode, signalCode } = this.child;
    if (exitCode === null && signalCode === null) {
      const exited = once(this.child, "exit");
      this.child.kill("SIGTERM");
      await exited;
    }
    rmSync(this.root, { recursive: true, force: true, maxRetries: 5 });
  }

  private waitFor(match: (event: any) => boolean, from: number): Promise<any> {
    return new Promise((resolve, reject) => {
      const done = () => {
        clearTimeout(timer);
        this.listeners = this.listeners.filter((l) => l !== check);
      };
      const check = () => {
        const event = this.events.slice(from).find(match);
        if (event) (done(), resolve(event));
      };
      const timer = setTimeout(() => {
        done();
        reject(new Error(`Timed out. ${this.stderr}`));
      }, 15_000);
      this.listeners.push(check);
      check();
    });
  }
}

// The scripted model of the calling session must not act on words meant for the old one.
export const callHandoff = (args: object) =>
  `CALL handoff ${JSON.stringify(args).replace("HANG", "H\\u0041NG").replace("FAIL", "F\\u0041IL")}`;

export async function until(
  condition: () => boolean | Promise<boolean>,
): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error("The condition never held.");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
