const focusLine = (focus: string) => (focus ? `\n\nFocus on: ${focus}` : "");

export const wrapUpPrompt = (focus: string) =>
  `This session is being handed off to a fresh one, which will replace it in this window. Afterwards you stay available, read-only, to answer its questions.

Wrap up now:
- Finish or stop the current step at a safe point. Start nothing new.
- Commit finished work where the project's rules allow it, and bring the plan and other working documents up to date.
- Stop background work, or write down what is still running and who owns it.

If something needs the user first, ask and wait. Once you are wrapped up, call the handoff tool with action "ready". The new session should have the same setup and permissions as this one, unless the user says otherwise. Pass any slash commands that takes in commands: for example, if you are on the inter-agent bus, "/inter-agent connect <your name>", which is free once you are gone. Do not write the handoff itself; your successor will ask for it.${focusLine(focus)}`;

export const kickoffPrompt = (focus: string, commands: string[]) =>
  `You are taking over from the previous session in this window, which reached the end of its useful context. The user approved this handoff, and its work is now yours. It is still available, read-only, through the handoff tool.

1. Onboard as the project's instructions say.
2. Call handoff with action "request". In the message, say what you have read and done so far.
3. Read the files it names, in order, until you can state the current state and the next action.
4. Call handoff with action "reply". Give your understanding of the mission, the state, the next step and what the user has authorized, with your remaining questions and anything that conflicts with what you read. One reply is usually enough, since each answer makes it reread its whole context; send another only if something is still wrong or unclear.
5. Call handoff with action "finish", then give the user a short report: current state, open work and next step.

If other agents knew the previous session by name, check that you have it, and tell those agents you have taken over. If you could not get it, say so in your report.

Then continue the work the user had already authorized. Stop and ask if the next step needs their decision or approval. Treat the handoff as a colleague's account and check claims that matter.${commands.length ? `\n\nAlready run for you: ${commands.join(", ")}` : ""}${focusLine(focus)}`;

/** Opens the first message to a copy of the old session, whichever question that is. */
export const introduction = `I am the new session that has taken over your work. You are now read-only: only the read tool works, and you must not continue the work. Answer from what you know, as plain text: I receive exactly what you write, so do not use the handoff tool or any messaging tool to reply.`;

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
- **Files to read**: in priority order, only what the next action needs, leaving out what I have read.
- **Insights**: gotchas, rejected approaches, what has not been tried, unverified assumptions, and anything that is not in the files.

Mark your own inferences as inferences. I will reply with my understanding for you to correct.${focusLine(focus)}`;

export const replyPrompt = (message: string) =>
  `Here is my understanding, with any questions:

${message}

---
Correct anything wrong or missing above and answer the questions. If it is all right, say so plainly. Then add anything you have not told me yet, especially what the user raised late in the session or only in passing.`;
