# pi-handoff

A [Pi](https://pi.dev) extension that hands your work over from a long session to a fresh one. The new session starts empty and asks the old one, which still knows everything, what it needs to know. The old one corrects any misunderstanding before work continues.

> Like this extension? See [my other Pi extensions](https://github.com/arcanemachine/pi-projects).

## Features

- **Nothing to prepare:** Type `/handoff` at any time; the agent wraps up before Pi switches.
- **Checked understanding:** The new session questions the old one, compares the answers with your files, and has its understanding confirmed.
- **Report before acting:** The new session reports where things stand and waits for your word.
- **Way back:** Reopen the old session with `/handoff back`, and return with `/handoff next`.
- **Agent-driven option:** Let the agent start handoffs on its own (off by default).

## How is this different from compaction?

Compaction keeps you in the same session and replaces older messages with a summary. If the summary misses something, the agent doesn't know that it's gone.

A handoff starts a new session, which can ask the old one about anything that is unclear. The old one still has its full context, and corrects mistakes before work continues. This takes longer and costs more tokens, so compaction is fine when the details don't matter much.

## Installation

```bash
pi install npm:@arcanemachine/pi-handoff
```

Then run `/reload` in Pi. Requires Pi 1.10.0+.

## Quick start

No settings or project files are needed. Type this at any time, even while the agent is busy:

```text
/handoff
```

Pi does not switch right away. The extension tells the agent how to wrap up: it gets to a safe stopping point, saves its work, and asks you if it needs something. Once it is ready, Pi switches by itself.

The new session has the same model and thinking level. It questions the old one, compares the answers with Git and what is running, and posts a short report: what is done, where things stand, what is next, and what needs you. It changes nothing until you tell it to continue.

## Usage

### Focus the next session

```text
/handoff finish the migration tests
```

Both sessions are told what to focus on.

### Let the agent start handoffs

```text
/handoff agent-driven allow
```

Without this, asking the agent in words is not enough: type `/handoff` yourself. `allow` holds for this session and those that take over from it, `allow-once` for a single handoff, and `deny` turns it off. `/handoff agent-driven` alone shows what is allowed and lets you choose.

The new session still waits for you. If you want handoffs at certain points, say so in your project's instructions.

### Go back or cancel

```text
/handoff back
/handoff next
/handoff cancel
```

`/handoff back` reopens the old session where it ended, and `/handoff next` returns to the newer one. Changes to your files stay, and the old session's agent is told that a newer one has worked since. Both also work during a handoff, once the new session has given its first reply.

Only one session runs at a time, so leaving stops its agent. While it is working, add `-f` or `--force` to leave anyway. To resume, return to that session and send a message.

`/handoff cancel` stops a handoff before the switch. `Escape` only pauses the agent: send a message to continue, or cancel.

## Configuration

To allow agent-driven handoffs by default, add this to `~/.pi/agent/settings.json` (or `<project>/.pi/settings.json` in a trusted project):

```json
{
  "pi-handoff": {
    "agentRequestsAllowed": true
  }
}
```

- `agentRequestsAllowed` (default `false`): Allow agent-driven handoffs from the start. Pass `pi --handoff-allow` for one run; `/handoff agent-driven` overrides both.

### Project instructions (optional)

If your project has an `AGENTS.md`, the agent also follows your own steps there for wrapping up, getting a new session up to speed, and formatting the report:

```markdown
## Handoffs

- **Before handoff:** Update `PLAN.md` and note running background jobs.
- **New session:** Read `PLAN.md` and check `git status` first.
- **Report:** Three bullets: done, next, blockers.
```

## Limitations

- **Token cost:** The old session reads its full context again for each answer, usually two or three times per handoff and mostly from the prompt cache. If the new session has to ask again later, that can miss the cache.
- **Nearly full sessions:** Pi's automatic compaction waits while the agent wraps up. Still, don't wait until the context is completely full.
- **Saved sessions only:** It does not work with `--no-session`, or in an empty session.
- **Your files:** While wrapping up, the agent may edit files and commit, as your project's rules allow.
- **Pending handoffs:** `/new`, `/resume`, `/fork`, or `/reload` cancels a handoff before it switches.
