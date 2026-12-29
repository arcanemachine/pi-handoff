import { spawn, type ChildProcess } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  rmdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";

/** Set in the reopened session's process, where the extension blocks every tool but read. */
export const OUTGOING_ENV = "PI_HANDOFF_OUTGOING";

const STDERR_LIMIT = 4000;

/** A private copy of the old session, so that questioning it never changes the original. */
export interface SessionCopy {
  file: string;
  /** The original's size when it was copied. A different size means the user has worked in it since. */
  originalSize: number;
}

/** Copied byte for byte: the session keeps its ID, which some providers key their prompt cache on. */
export function copySession(sessionFile: string): SessionCopy {
  const file = join(
    mkdtempSync(join(tmpdir(), "pi-handoff-")),
    "session.jsonl",
  );
  copyFileSync(sessionFile, file);
  return { file, originalSize: statSync(file).size };
}

export function matchesOriginal(
  copy: SessionCopy,
  sessionFile: string,
): boolean {
  return (
    existsSync(copy.file) &&
    (!existsSync(sessionFile) ||
      statSync(sessionFile).size === copy.originalSize)
  );
}

export function deleteCopy(copy: SessionCopy): void {
  rmSync(copy.file, { force: true });
  // Its directory goes only when that is empty, whatever the path in the session's log says.
  try {
    rmdirSync(dirname(copy.file));
  } catch {}
}

export interface OutgoingOptions {
  sessionFile: string;
  cwd: string;
  provider?: string;
  model?: string;
  thinking?: string;
  extraArgs?: string[];
}

export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface Answer {
  text: string;
  usage: Usage;
}

interface Waiter {
  resolve(answer: Answer): void;
  reject(error: Error): void;
  text: string;
  error?: string;
  usage: Usage;
}

/** The previous session, reopened from a copy of its file in a hidden Pi process. */
export class OutgoingSession {
  private child?: ChildProcess;
  private waiter?: Waiter;
  private stopping?: Promise<void>;
  private stderr = "";

  constructor(private readonly options: OutgoingOptions) {}

  async ask(message: string, signal?: AbortSignal): Promise<Answer> {
    if (this.waiter)
      throw new Error("The previous session is still answering.");
    // Two processes must not write to one session file.
    await this.stopping;
    signal?.throwIfAborted();
    const child = this.child ?? this.start();
    return new Promise<Answer>((resolve, reject) => {
      const onAbort = () => {
        this.settle(new Error("Cancelled."));
        void this.stop();
      };
      const done = () => signal?.removeEventListener("abort", onAbort);
      this.waiter = {
        resolve: (answer) => (done(), resolve(answer)),
        reject: (error) => (done(), reject(error)),
        text: "",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.send(child, { id: "ask", type: "prompt", message });
    });
  }

  /** Resolves once the process is gone. */
  async stop(): Promise<void> {
    const child = this.child;
    this.child = undefined;
    if (!child || child.exitCode !== null) return this.stopping;
    this.stopping = new Promise((resolve) =>
      child.once("exit", () => resolve()),
    );
    child.kill("SIGTERM");
    setTimeout(() => {
      if (child.exitCode === null) child.kill("SIGKILL");
    }, 3000).unref();
    return this.stopping;
  }

  private start(): ChildProcess {
    const {
      sessionFile,
      cwd,
      provider,
      model,
      thinking,
      extraArgs = [],
    } = this.options;
    const args = [
      process.argv[1]!,
      "--mode",
      "rpc",
      "--session",
      sessionFile,
      ...(provider && model ? ["--provider", provider, "--model", model] : []),
      ...(thinking ? ["--thinking", thinking] : []),
      ...extraArgs,
    ];
    const child = spawn(process.execPath, args, {
      cwd,
      env: { ...process.env, [OUTGOING_ENV]: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    this.stderr = "";

    // Split on LF only: readline also splits on U+2028/2029, which JSON allows.
    const decoder = new StringDecoder("utf8");
    let buffer = "";
    child.stdout!.on("data", (chunk: Buffer) => {
      buffer += decoder.write(chunk);
      const lines = buffer.split("\n");
      buffer = lines.pop()!;
      for (const line of lines) if (line) this.handle(child, line);
    });
    child.stderr!.on("data", (chunk: Buffer) => {
      this.stderr = (this.stderr + chunk.toString()).slice(-STDERR_LIMIT);
    });
    child.stdin!.on("error", () => {});
    const gone = (why: string) => {
      if (this.child !== child) return;
      this.child = undefined;
      this.settle(new Error(`${why}\n${this.stderr}`.trim()));
    };
    child.on("error", (error) => gone(error.message));
    child.on("exit", (code) => gone(`The previous session exited (${code}).`));
    return child;
  }

  private send(child: ChildProcess, record: object): void {
    child.stdin!.write(`${JSON.stringify(record)}\n`);
  }

  private handle(child: ChildProcess, line: string): void {
    let event: any;
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }
    // Nobody can see this session's dialogs, so decline them.
    if (
      event.type === "extension_ui_request" &&
      ["select", "confirm", "input", "editor"].includes(event.method)
    ) {
      this.send(child, {
        type: "extension_ui_response",
        id: event.id,
        cancelled: true,
      });
      return;
    }
    const waiter = this.waiter;
    if (!waiter) return;
    if (event.type === "response" && event.id === "ask" && !event.success) {
      this.settle(new Error(event.error ?? "The prompt was rejected."));
    } else if (
      event.type === "response" &&
      event.id === "ask" &&
      event.data?.disposition === "handled"
    ) {
      this.settle(new Error("An extension took the message; reword it."));
    } else if (
      event.type === "message_end" &&
      event.message?.role === "assistant"
    ) {
      const { content, usage, stopReason, errorMessage } = event.message;
      const text = content
        .filter((part: any) => part.type === "text")
        .map((part: any) => part.text)
        .join("\n")
        .trim();
      // Part of an answer may come before a tool call.
      if (text) waiter.text += (waiter.text && "\n\n") + text;
      waiter.error =
        stopReason === "error" || stopReason === "aborted"
          ? (errorMessage ?? stopReason)
          : undefined;
      for (const key of Object.keys(waiter.usage) as (keyof Usage)[])
        waiter.usage[key] += usage?.[key] ?? 0;
    } else if (event.type === "agent_settled") {
      if (waiter.error) this.settle(new Error(waiter.error));
      else if (!waiter.text) this.settle(new Error("It gave no answer."));
      else this.settle({ text: waiter.text, usage: waiter.usage });
    }
  }

  private settle(result: Answer | Error): void {
    const waiter = this.waiter;
    this.waiter = undefined;
    if (result instanceof Error) waiter?.reject(result);
    else waiter?.resolve(result);
  }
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
