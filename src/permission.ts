import {
  getAgentDir,
  SettingsManager,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";

const FLAG = "handoff-allow";
const SETTINGS_KEY = "pi-handoff";
const SETTING = "agentRequestsAllowed";
const MESSAGE_TYPE = "pi-handoff-permission";
const MEMORY = Symbol.for("pi-handoff.permission");

/** Whether the agent may start a handoff by itself. */
export type Permission = "allowed" | "once" | "denied";

/** Outlives an instance of the extension, which Pi replaces with each session and `/reload`. */
interface Memory {
  /** What the user chose with the command. */
  isAllowed?: boolean;
  /** A handoff is opening another session, which keeps the choice. */
  carriesOver?: symbol;
}

const HOW =
  'call the handoff tool with action "start". This is a permission, not a request: do it only when a piece of work is finished and a fresh session would serve the next one better, or when your instructions say so.';
const PERMISSION_AT_START = `You may hand this session off yourself, without asking: ${HOW}`;
const PERMISSION_CHANGED: Record<Permission, string> = {
  allowed: `The user now lets you hand this session off yourself, without asking: ${HOW}`,
  once: `The user now lets you hand this session off yourself one time, without asking: ${HOW}`,
  denied:
    "You may no longer hand this session off yourself. The user can still type /handoff.",
};

export class HandoffPermission {
  private readonly memory: Memory;
  /** When the user allowed it one time, until the agent does it. */
  private allowedOnceAt?: number;
  private isAllowedBySettings = false;

  constructor(private readonly pi: ExtensionAPI) {
    const store = globalThis as { [MEMORY]?: Memory };
    this.memory = store[MEMORY] ??= {};
    pi.registerFlag(FLAG, {
      description: "Let the agent start a handoff itself",
      type: "boolean",
      default: false,
    });
  }

  get current(): Permission {
    if (this.allowedOnceAt) return "once";
    const isAllowed =
      this.memory.isAllowed ??
      (this.pi.getFlag(FLAG) === true || this.isAllowedBySettings);
    return isAllowed ? "allowed" : "denied";
  }

  /** The choice stays for `/reload` and for the sessions of a handoff, and is gone in any other. */
  startSession(reason: string, ctx: ExtensionContext): void {
    if (reason !== "reload" && !this.memory.carriesOver)
      this.memory.isAllowed = undefined;
    this.memory.carriesOver = undefined;
    this.isAllowedBySettings = readSetting(ctx) ?? false;
  }

  /** Opens another session of the same handoff. */
  async carryOver<Result>(open: () => Promise<Result>): Promise<Result> {
    const own = Symbol();
    this.memory.carriesOver = own;
    try {
      return await open();
    } finally {
      // This can end late, when the user is already going on to another session.
      if (this.memory.carriesOver === own) this.memory.carriesOver = undefined;
    }
  }

  /** For the user: what the permission is now. */
  set(permission: Permission): string {
    if (permission === "once") {
      if (this.current === "allowed")
        return "The agent may already hand off by itself, not only one time.";
      this.allowedOnceAt = Date.now();
      return "The agent may hand off by itself one time.";
    }
    this.allowedOnceAt = undefined;
    this.memory.isAllowed = permission === "allowed";
    return permission === "allowed"
      ? "The agent may hand off by itself during this session, and so may the sessions that take over from it."
      : "The agent may not hand off by itself during this session.";
  }

  /** The agent has started a handoff. */
  use(): void {
    this.allowedOnceAt = undefined;
  }

  /** For the user. */
  describe(): string {
    if (this.current === "once")
      return "The agent may hand off by itself one time";
    const isAllowed = this.current === "allowed";
    const source =
      this.memory.isAllowed !== undefined
        ? "during this session"
        : this.pi.getFlag(FLAG) === true
          ? "by flag"
          : isAllowed
            ? "by settings"
            : "by default";
    return `The agent ${isAllowed ? "may" : "may not"} hand off by itself (${source})`;
  }

  /** What the agent has to be told, if that is not in its context yet. */
  createMessage(ctx: ExtensionContext) {
    const permission = this.current;
    // A compaction can have removed the last one.
    const told = ctx.sessionManager
      .buildSessionProjection()
      .entries.flatMap(({ sourceEntry, messages }) =>
        messages.length > 0 &&
        sourceEntry.type === "custom_message" &&
        sourceEntry.customType === MESSAGE_TYPE
          ? [sourceEntry.details as { permission: Permission; at?: number }]
          : [],
      )
      .at(-1);
    const at = this.allowedOnceAt;
    if ((told?.permission ?? "denied") === permission && told?.at === at)
      return undefined;
    const isChange =
      told !== undefined ||
      permission !== "allowed" ||
      this.memory.isAllowed !== undefined;
    return {
      customType: MESSAGE_TYPE,
      content: isChange ? PERMISSION_CHANGED[permission] : PERMISSION_AT_START,
      display: false,
      details: { permission, at },
    };
  }
}

/** A trusted project's setting comes before the global one. */
function readSetting(ctx: ExtensionContext): boolean | undefined {
  try {
    const projectTrusted = ctx.isProjectTrusted();
    const manager = SettingsManager.create(ctx.cwd, getAgentDir(), {
      projectTrusted,
    });
    const scopes = [
      ...(projectTrusted ? [manager.getProjectSettings()] : []),
      manager.getGlobalSettings(),
    ] as unknown as Record<string, Record<string, unknown> | undefined>[];
    for (const settings of scopes) {
      const value = settings[SETTINGS_KEY]?.[SETTING];
      if (typeof value === "boolean") return value;
      if (value !== undefined)
        ctx.ui.notify(
          `Ignoring ${SETTINGS_KEY}.${SETTING}: it must be true or false.`,
          "warning",
        );
    }
  } catch {
    // Pi reports broken settings itself.
  }
  return undefined;
}
