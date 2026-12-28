// Runs a whole handoff through real Pi: node scripts/live.mjs <model> [pi flags]
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const [model, ...flags] = process.argv.slice(2);
const root = mkdtempSync("/tmp/pi-handoff-live-");
const cwd = join(root, "work");
mkdirSync(cwd);
writeFileSync(
  join(cwd, "AGENTS.md"),
  "# Shelf\n\nA tiny list app. The plan is in PLAN.md; read it to onboard.\n",
);
writeFileSync(
  join(cwd, "PLAN.md"),
  "# Plan\n\n1. [done] Pick a storage format: JSON\n2. [next] Write save.js\n3. Write load.js\n",
);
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
  "Read PLAN.md, then write save.js: export save(name, items), which writes the items as JSON to <name>.shelf. Don't add any dependencies, and leave load.js to me: I want to write that one myself. Mark step 2 done in the plan.",
  "Now make save() refuse names containing a slash. Don't test it yet, I'm in a hurry.",
  "I still haven't decided whether to encrypt the files. Also, my sister may want to use this on Windows some day. Next would be a list.js that prints the saved shelves, go ahead with that after the handoff. Just reply ok.",
  "/handoff",
];
let finished = false;
let buffer = "";
child.stdout.on("data", (chunk) => {
  buffer += chunk;
  const lines = buffer.split("\n");
  buffer = lines.pop();
  for (const line of lines.filter(Boolean)) {
    const e = JSON.parse(line);
    if (e.type === "tool_execution_start")
      log("CALL", e.toolName, JSON.stringify(e.args));
    if (e.type === "tool_execution_end") {
      log(
        e.isError ? "FAILED" : "RESULT",
        e.toolName,
        JSON.stringify(e.result?.details?.usage ?? ""),
      );
      if (e.toolName === "handoff" || e.isError)
        console.log(e.result?.content?.[0]?.text);
      if (e.toolName === "handoff" && e.args?.action === "finish")
        finished = true;
      if (e.result?.content?.[0]?.text === "Handoff finished.") finished = true;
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
