import {
  type ExtensionAPI,
  type ExtensionContext,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import type { SessionCopy } from "./outgoing.js";

export const LINK_TYPE = "pi-handoff";
/** Marks the old session, so that it knows when the user comes back to it. */
export const HANDED_OFF_TYPE = "pi-handoff-handed-off";

/** Kept in the new session, so the exchange survives a reload. */
export interface Link {
  sessionFile: string;
  provider?: string;
  model?: string;
  thinking: ReturnType<ExtensionAPI["getThinkingLevel"]>;
  focus: string;
  /** Slash commands that give the new session the old one's setup. */
  commands?: string[];
  copy?: SessionCopy;
  /** The copy has answered a message that opened with the introduction. */
  introduced?: boolean;
  /** The old session has confirmed the new one's read-back, or has answered a second one. */
  confirmed: boolean;
  /** The old session has turned down a read-back. */
  rejected?: boolean;
  finished: boolean;
}

/** The latest session this one was handed off to. Forks of this session have the same parent, but no link to it. */
export async function findNextSession(
  ctx: ExtensionContext,
): Promise<{ file: string; link: Link } | undefined> {
  const file = ctx.sessionManager.getSessionFile();
  const sessions = await SessionManager.list(
    ctx.cwd,
    ctx.sessionManager.getSessionDir(),
  );
  const children = sessions
    .filter(({ parentSessionPath }) => file && parentSessionPath === file)
    .sort((a, b) => b.created.getTime() - a.created.getTime());
  for (const { path } of children) {
    const link = findLink(SessionManager.open(path));
    if (link && link.sessionFile === file) return { file: path, link };
  }
  return undefined;
}

/** A fork copies the mark, but was not handed off itself. */
export function wasHandedOff(ctx: ExtensionContext): boolean {
  const entry = ctx.sessionManager
    .getBranch()
    .findLast(
      (entry) =>
        entry.type === "custom" && entry.customType === HANDED_OFF_TYPE,
    );
  if (entry?.type !== "custom") return false;
  const { handedOff, sessionId } = entry.data as {
    handedOff: boolean;
    sessionId?: string;
  };
  return handedOff && sessionId === ctx.sessionManager.getSessionId();
}

/** An unnamed session goes by its first message, as in /resume. */
export function getSessionName(ctx: ExtensionContext): string {
  return (
    ctx.sessionManager.getSessionName() ?? getFirstUserMessage(ctx) ?? "Handoff"
  );
}

/** "name" is followed by "name-2", then "name-3". A longer number, such as a year, is part of the name. */
export function buildNextSessionName(name: string): string {
  const [, base, number] = name.match(/^(.*?)(?:-([2-9]|[1-9]\d))?$/s)!;
  return `${base}-${Number(number ?? 1) + 1}`;
}

function getFirstUserMessage(ctx: ExtensionContext): string | undefined {
  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type !== "message" || entry.message.role !== "user") continue;
    const { content } = entry.message;
    const text =
      typeof content === "string"
        ? content
        : content
            .map((part) => (part.type === "text" ? part.text : ""))
            .join(" ");
    const line = text.replace(/\s+/g, " ").trim();
    if (line)
      return line.length > 60 ? `${line.slice(0, 59).trimEnd()}…` : line;
  }
  return undefined;
}

export function findLink(
  sessionManager: ExtensionContext["sessionManager"],
): Link | undefined {
  const entry = sessionManager
    .getBranch()
    .findLast(
      (entry) => entry.type === "custom" && entry.customType === LINK_TYPE,
    );
  return entry?.type === "custom" ? (entry.data as Link) : undefined;
}
