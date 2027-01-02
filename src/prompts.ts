const focusLine = (focus: string) => (focus ? `\n\nFocus on: ${focus}` : "");

export const wrapUpPrompt = (focus: string) =>
  `This session is being handed off to a fresh one, which will replace it in this window. Afterwards you stay available, read-only, to answer its questions.

Wrap up now:
- Finish or stop the current step at a safe point. Start nothing new.
- Commit finished work where the project's rules allow it, and bring the plan and other working documents up to date.
- Stop background work, or write down what is still running and who owns it.
- Follow any wrap-up or pre-handoff steps in the project's instructions.

If something needs the user first, ask and wait. Once you are wrapped up, call the handoff tool with action "ready". The new session should have the same setup and permissions as this one, unless the user says otherwise. Pass any slash commands that takes in commands: for example, if you are on the inter-agent bus, "/inter-agent connect <your name>", which is free once you are gone. Unless the project's instructions ask for a written handoff, do not write one: your successor will ask you for it.${focusLine(focus)}`;

export const kickoffPrompt = (focus: string, commands: string[]) =>
  `You are taking over from the previous session in this window, which reached the end of its useful context. The user approved this handoff, and its work is now yours. It is still available, read-only, through the handoff tool.

1. Onboard as the project's instructions say. Leave files that are meant for a certain kind of work until that work starts.
2. Call handoff with action "request". In the message, say what you have read and done so far.
3. Read only what it lists for before the report, and skip code, plans and logs meant for later work. If something in the handoff is unclear, ask in step 4 instead of searching. Compare the handoff with what you have read, with git (status, log, local and remote branches), and with what is running. Look, but change nothing yet.
4. Call handoff with action "reply". Give your understanding of the mission, the state, the next step, what the user has authorized and the limits they set. Say what you checked, everything that didn't match, and your remaining questions. One reply is usually enough, since each answer makes it reread its whole context. If it ends with "Not confirmed", put right what it says and reply once more.
5. Call handoff with action "finish", then touch base with the user in a short report. If the project's own instructions give a shape for this report, use that; otherwise use this:

   **👋 Touch base**

   **What we did**: what is finished
   **Where we're at**: what is under way, and what is not or could not be checked
   **What's next**: numbered, in order
   **Watch out**: what could surprise the user, can't be undone, or anything important the previous session corrected
   **Needs you**: numbered questions, each with a recommendation; the last asks for the kickoff

   Put one to three short lines under each bold heading. Leave out any part with nothing to say; **Needs you** always comes last and always asks for the kickoff.

If other agents knew the previous session by name, check that you have it, and tell those agents you have taken over. If you could not get it, say so in your report (under **Watch out**).

Then stop and wait for the kickoff: the user's word to start. Until then, start nothing and change nothing, not even work they had already authorized: they may want to change direction first. Trust the handoff: beyond step 3, check a claim when you act on it, not before the report. In the report, don't call something checked that you only know from the handoff. Treat what it says the user said as reliable.${commands.length ? `\n\nAlready run for you: ${commands.join(", ")}` : ""}${focusLine(focus)}`;

/** Opens the first message to a copy of the old session, whichever question that is. */
export const introduction = `I am the new session that has taken over your work. You are now read-only: only the read tool works, and you must not continue the work. Answer from what you know, as plain text: I receive exactly what you write, so do not use the handoff tool or any messaging tool to reply.`;

export const lateQuestionPrompt = (question: string) =>
  `The handoff is finished, and I have one more question:

${question}`;

/** Comes last before the report, by itself: earlier, among the other steps, it would be skipped. */
export const finishedMessage = (previousSessionFile: string) =>
  `Handoff finished. If you miss something later, look in the files first, then in the previous session's log: ${previousSessionFile}

Before your report: Did you follow the onboarding process correctly? If not, do any steps you missed.`;

/** For the old session, when the user comes back to it and says something. */
export const returnedPrompt = (nextSessionFile: string) =>
  `This session was handed off, and a newer session has carried on its work since. The user has now come back to this one. You can use all your tools again.

Files, plans and running processes may have changed: check them before you rely on what you remember. Answer the user, and carry on with the work only if they ask you to. If you need to know what the newer session did, its log is ${nextSessionFile}`;

export const requestPrompt = (progress: string, focus: string) =>
  `**What I have done so far**
${progress}

Correct anything I have misunderstood, then hand off. Where a file already covers something, name the file instead of repeating it; spend the words on what no file says:

- **Mission**: 2-4 plain sentences on what we are doing, what done looks like and why it matters.
- **Work done**: what was completed and how it was verified.
- **Current state**: work in progress and exactly where it stands, including anything uncommitted, unreviewed or still running.
- **Not quite done**: anything written down as done, checked or reviewed that isn't fully, such as later changes nobody has looked at.
- **What's ahead**: the remaining path, open questions and likely problems.
- **Authorization**: what the user has approved, declined or not yet decided. Quote them where wording matters, above all limits on what not to do.
- **Key context**: paths, branch, environment, decisions and constraints.
- **Other agents**: the name they know you by, and who needs to hear that you were replaced. Skip this if you worked with none.
- **Files to read**, leaving out what I have read, in two lists. **Before the report**: only what my first report to the user still needs, such as the plan, and often nothing; name the sections of long files. **Once the work starts**: what the next action needs.
- **Insights**: gotchas, rejected approaches, what has not been tried, unverified assumptions, and anything that is not in the files.

Mark your own inferences as inferences. I will reply with my understanding for you to correct.${focusLine(focus)}`;

export const replyPrompt = (message: string) =>
  `Here is my understanding, with any questions:

${message}

---
Correct anything wrong or missing above and answer the questions. Compare it with what the user said, above all the limits they set, and with what is unfinished or was never checked. Then add anything you have not told me yet, especially what the user raised late in the session or only in passing.

End with one line of its own: "Confirmed", or "Not confirmed: <why>" if I would do the wrong thing by acting on my understanding, even with your corrections, or if I left out a check that the project requires before the report. Small corrections are still "Confirmed".`;

/** Whether the old session's answer ends in "Not confirmed". An answer without a verdict counts as confirmed. */
export function rejectsUnderstanding(answer: string): boolean {
  // The last line that opens with a verdict, whatever markup surrounds it.
  const verdict = [...answer.matchAll(/^\W*(not )?confirmed\b/gim)].at(-1);
  return verdict?.[1] !== undefined;
}
