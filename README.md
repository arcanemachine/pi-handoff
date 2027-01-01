# pi-handoff

A [Pi](https://pi.dev) extension that replaces a full session with a fresh one, as an alternative to compaction. The new session gets a handoff from the old one, reports to you, and waits for your word before it continues the work.

## Installation

```bash
pi install git:github.com/arcanemachine/pi-handoff
```

Or load it from a local clone with `pi -e /path/to/pi-handoff/src/index.ts`.

## Usage

```text
/handoff [focus]
/handoff cancel
/handoff back
/handoff next
```

1. The current session wraps up: it finishes its step, commits, updates the plan and does any wrap-up steps of your project's own.
2. Pi switches to a fresh session in the same window, on the same model and thinking level.
3. The new session onboards and asks for a handoff. The old one answers from its full context, reopened in a hidden Pi process.
   It gets the same setup and permissions: the old session passes on slash commands to run first, such as `/inter-agent connect <name>`.
4. The new session checks the handoff against the files, then sends back its understanding. The old one corrects it, and confirms it or not. If not, the new session has to send one more.
5. The hidden process closes, and the new session touches base with a short report: what was done, where things stand, what is next, what to watch out for, and what needs you. It starts when you say so (the kickoff).

`cancel` works until the switch. Escape only stops the agent, and the handoff stays active: send a message to go on, or cancel it. If the agent was still busy with something else when you typed `/handoff`, Escape stops that and the wrap-up starts. If you say something just before it, such as "wait", the old session stays until its agent is ready again.

While it answers, the old session is read-only: every tool except `read` is blocked. Its tools stay listed, because removing them would miss the prompt cache and reread the whole context at full price.

### Going back

`/handoff back` opens the previous session, and `/handoff next` returns to the newer one. Both also work during a handoff, which then continues where it was. Wait for the new session's first answer before you go back. If the agent is working, Pi asks before it stops it. `next` runs the setup commands again.

The old session is as you left it, since the new one only ever questions a copy. It can work again if you ask it to. Its agent is told that a newer session has taken over, so that the two don't both carry on by themselves.

The new session can also ask the old one a question after the handoff. That is a last resort, because the old session rereads its whole context: the agent is told to look in the files and the old session's log first.

### Letting the agent start it

```bash
pi --handoff-allow
```

The agent can then start a handoff itself, with the same steps. It is off by default. Tell the agent when to do it, for example in your project's instructions. The flag also applies to the sessions that follow in the same window.

## Development

```bash
pnpm run typecheck
pnpm run test          # real Pi processes with a scripted model, no network
pnpm run format:check
node scripts/live.mjs <provider/model>   # a whole handoff on a real model, which costs tokens
```
