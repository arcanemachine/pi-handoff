# Changelog

## 0.7.1

- Before its first report, the new session reads only what the report needs. Files for the next piece of work wait until that work starts, and it asks the old session about anything unclear instead of searching for it.
- The new session still compares the handoff with git and with what is running, now with remote branches too. It checks other claims when it acts on them, and does not report them as checked.
- Right before its report, the new session is asked whether it followed the onboarding process correctly, and to do any steps it missed.

## 0.7.0

- Add `/handoff agent-driven allow|allow-once|deny`, which controls whether the agent may start a handoff by itself. Without a choice, it shows what is allowed now. It is still off by default.
- Add the setting `pi-handoff.agentRequestsAllowed`, which does the same as `--handoff-allow`.
- `/handoff back` and `/handoff next` no longer ask whether to leave while the agent is working. They stay, unless you add `-f` or `--force`, which stops the agent.
- Tell the agent when it may start a handoff, also with `--handoff-allow`. Before, it could not know.
- Tell the agent that you can type `/handoff` at any time: it has nothing to prepare, gets the steps for wrapping up then, and the switch waits until it is ready.

## 0.6.5

- Keep the handoff active when you press Escape while the agent wraps up, and say so. Since 0.6.2, that cancelled it. `/handoff cancel` still does.

## 0.6.4

- Tell the new session to trust the handoff but verify what it can, and to take what it says you said as reliable.

## 0.6.3

- Clearer footer status, such as `Handoff: Wrapping up... 🤝`. It no longer names `/handoff cancel`, which still works.

## 0.6.2

- Cancel the handoff when you press Escape while the agent wraps up. Before, it stayed pending until `/handoff cancel`.

## 0.6.1

- Follow the project's own wrap-up steps before the switch, and write a handoff file only if the project's instructions ask for one.

## 0.6.0

- Give the new session a standard shape for its touch-base report (what we did, where we're at, what's next, watch out, needs you), unless the project's instructions define their own.

## 0.5.0

- After its report, the new session waits for your word (the kickoff) instead of carrying on by itself.

## 0.4.1

- Number the names of new sessions as `name-2`, `name-3`, instead of `name (2)`.

## 0.4.0

- Offer `(no focus)`, `back`, `next` and `cancel` when completing `/handoff`, and show its arguments in the description.

## 0.3.0

- Add `/handoff back` and `/handoff next`, to go back to the previous session and return.
- The old session's file no longer changes after the switch: the new session questions a copy.
- The new session checks the handoff against the files before its read-back, and the old session can turn the read-back down once.
- Show the handoff's prompts and steps as single lines, and its state in the footer.
- Name the new session after the old one.
- Stay in the old session when the user says something, or interrupts, before the switch.
- Hold off automatic compaction while the old session wraps up.
- The new session can ask the old one a question after the handoff, as a last resort.

## 0.2.0

- Add the `--handoff-allow` launch flag, which lets the agent start a handoff itself.

## 0.1.0

- Add `/handoff`: replace a session with a fresh one in the same window. The new session questions the old one, read-only, before it carries on.
