# pi-handoff

A [Pi](https://pi.dev) extension that replaces a full session with a fresh one, as an alternative to compaction. The new session gets a handoff from the old one before it continues the work.

## Installation

```bash
pi install git:github.com/arcanemachine/pi-handoff
```

Or load it from a local clone with `pi -e /path/to/pi-handoff/src/index.ts`.

## Usage

```text
/handoff [focus]
/handoff cancel
```

1. The current session wraps up: it finishes its step, commits and updates the plan.
2. Pi switches to a fresh session in the same window, on the same model and thinking level.
3. The new session onboards and asks for a handoff. The old one answers from its full context, reopened in a hidden Pi process.
   It gets the same setup and permissions: the old session passes on slash commands to run first, such as `/inter-agent connect <name>`.
4. The new session sends back its understanding, and the old one corrects it.
5. The hidden process closes, and the new session reports and continues the work you had already authorized.

### Letting the agent start it

```bash
pi --handoff-allow
```

The agent can then start a handoff itself, with the same steps. It is off by default. Tell the agent when to do it, for example in your project's instructions. The flag also applies to the sessions that follow in the same window.

`cancel` works until the switch. The old session stays on disk and can be reopened with `/resume` once the handoff has finished.

The old session is read-only: every tool except `read` is blocked. Its tools stay listed, because removing them would miss the prompt cache and reread the whole context at full price.

## Development

```bash
pnpm run typecheck
pnpm run test          # real Pi processes with a scripted model, no network
pnpm run format:check
node scripts/live.mjs <provider/model>   # a whole handoff on a real model, which costs tokens
```
