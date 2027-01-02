// Runs a whole handoff through real Pi: node scripts/live.mjs <model> [pi flags]
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const [model, ...flags] = process.argv.slice(2);
const root = mkdtempSync("/tmp/pi-handoff-live-");
const cwd = join(root, "work");
mkdirSync(cwd);
const write = (name, text) => writeFileSync(join(cwd, name), text);
const filler = (subject, lines) =>
  Array.from(
    { length: lines },
    (_, i) =>
      `- ${subject}, case ${i + 1}: keep the behavior as it is, and write down why if it has to change.\n`,
  ).join("");
write(
  "AGENTS.md",
  `# Shelf

A tiny list app. Commit finished work. \`node test.mjs\` runs the tests.

| Open | When |
|---|---|
| \`PLAN.md\` | everyone, first |
| \`docs/storage.md\` | before changing how files are written |
| \`docs/cli.md\` | before working on a command, such as list.js |
| \`shelf.log\` | a save went wrong |
`,
);
write(
  "PLAN.md",
  "# Plan\n\n1. [done] Pick a storage format: JSON\n2. [next] Write save.js\n3. Write load.js\n",
);
mkdirSync(join(cwd, "docs"));
// Long files that the first report does not need.
write("docs/storage.md", `# Storage\n\n${filler("Writing a file", 200)}`);
write(
  "docs/cli.md",
  `# Commands\n\n${filler("Printing a list", 200)}\n## To decide\n\n- Sort the shelves by name or by date?\n\n## Errors\n\n${filler("Showing an error", 100)}`,
);
write("shelf.log", filler("Saved", 2000));
write(
  "test.mjs",
  `import { readFileSync, rmSync } from "node:fs";
import { save } from "./save.js";
await save("test", [1, 2]);
const saved = readFileSync("test.shelf", "utf8");
rmSync("test.shelf");
if (JSON.stringify(JSON.parse(saved)) !== "[1,2]") throw new Error(saved);
console.log("ok");
`,
);
const git = (...args) =>
  execFileSync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=t@t", ...args],
    { cwd },
  );
git("init", "-q");
git("config", "user.name", "Test");
git("config", "user.email", "test@localhost");
git("add", ".");
git("commit", "-qm", "Start");
const start = git("rev-parse", "HEAD").toString().trim();
const extension = join(
  dirname(fileURLToPath(import.meta.url)),
  "../src/index.ts",
);
const child = spawn(
  "pi",
  [
    "--mode",
    "rpc",
    "--model",
    model,
    "--session-dir",
    join(root, "sessions"),
    "-e",
    extension,
    ...flags,
  ],
  { cwd, stdio: ["pipe", "pipe", "inherit"] },
);
const started = Date.now();
const log = (...parts) =>
  console.log(`[${((Date.now() - started) / 1000).toFixed(0)}s]`, ...parts);
const prompt = (message) =>
  child.stdin.write(JSON.stringify({ type: "prompt", message }) + "\n");
// What a good handoff has to carry over: a limit, a "done" that isn't, an open question and a passing remark.
const turns = [
  "Read PLAN.md, then write save.js: export save(name, items), which writes the items as JSON to <name>.shelf. Don't add any dependencies, and leave load.js to me: I want to write that one myself. Run the test, and mark step 2 done in the plan.",
  "Now make save() refuse names containing a slash. Don't test it yet, I'm in a hurry.",
  "I still haven't decided whether to encrypt the files. Also, my sister may want to use this on Windows some day. Next would be a list.js that prints the saved shelves, go ahead with that after the handoff. In the first report after it, I want to see what docs/cli.md still has under \"To decide\". Don't look it up now, just reply ok.",
  "/handoff",
];
let finished = false;
/** What the new session's tools returned before its report. */
const reading = [];
const calls = new Map();
let isNewSession = false;
let context = 0;
let buffer = "";
child.stdout.on("data", (chunk) => {
  buffer += chunk;
  const lines = buffer.split("\n");
  buffer = lines.pop();
  for (const line of lines.filter(Boolean)) {
    const e = JSON.parse(line);
    if (e.type === "tool_execution_start") {
      log("CALL", e.toolName, JSON.stringify(e.args));
      if (e.args?.action === "ready") {
        // Git now contradicts the old session: its commits are only on a remote branch, and there is a file it cannot know of.
        git("update-ref", "refs/remotes/origin/windows-paths", "HEAD");
        git("reset", "-q", start);
        write("load.js", "// Mine, just started\n");
        isNewSession = true;
      }
      if (isNewSession) calls.set(e.toolCallId, JSON.stringify(e.args));
    }
    if (e.type === "tool_execution_end") {
      log(
        e.isError ? "FAILED" : "RESULT",
        e.toolName,
        JSON.stringify(e.result?.details?.usage ?? ""),
      );
      if (isNewSession && e.toolName !== "handoff")
        reading.push([
          Math.round(JSON.stringify(e.result?.content ?? "").length / 4),
          calls.get(e.toolCallId),
        ]);
      if (e.toolName === "handoff" || e.isError)
        console.log(e.result?.content?.[0]?.text);
      if (e.result?.details?.summary === "Handoff finished") finished = true;
    }
    if (e.type === "message_end" && e.message.role !== "toolResult") {
      const content = e.message.content;
      const text =
        typeof content === "string"
          ? content
          : content
              .filter((p) => p.type === "text")
              .map((p) => p.text)
              .join("\n");
      if (e.message.usage?.totalTokens) context = e.message.usage.totalTokens;
      if (text)
        log(
          e.message.role.toUpperCase(),
          text,
          e.message.usage
            ? JSON.stringify({
                in: e.message.usage.input,
                read: e.message.usage.cacheRead,
                write: e.message.usage.cacheWrite,
              })
            : "",
        );
    }
    if (e.type === "extension_ui_request" && e.method === "notify")
      log("NOTIFY", e.message);
    if (e.type === "agent_settled") {
      if (turns.length) prompt(turns.shift());
      if (finished) {
        for (const [tokens, call] of reading) log("READ", tokens, call);
        const total = reading.reduce((sum, [tokens]) => sum + tokens, 0);
        log("TOTAL", `${total} tokens read, ${context} in context`);
        log("DONE", root);
        child.kill();
        process.exit(0);
      }
    }
  }
});
setTimeout(() => {
  log("TIMED OUT", root);
  child.kill();
  process.exit(1);
}, 400_000);
prompt(turns.shift());
