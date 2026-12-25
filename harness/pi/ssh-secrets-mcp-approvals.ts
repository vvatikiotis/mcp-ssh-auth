/**
 * pi extension: asks the Operator before every tool of the MCP server that features/tools.feature marks "ask"
 * (`id-tools-list`; see also features/harness-setup.feature). Installed at user level by scripts/install-pi.ts.
 */

/** The parts of pi's extension API that this extension uses (`@earendil-works/pi-coding-agent`). */
interface ToolCallEvent {
  readonly toolName: string;
  readonly input: Record<string, unknown>;
}

interface ToolCallContext {
  readonly hasUI: boolean;
  readonly ui: {
    select(title: string, options: string[], opts?: { blockedKind?: "permission" }): Promise<string | undefined>;
  };
}

type ToolCallResult = { block: true; reason: string } | undefined;

interface ExtensionAPI {
  on(event: "tool_call", handler: (event: ToolCallEvent, ctx: ToolCallContext) => Promise<ToolCallResult>): void;
}

/** pi names the MCP server's tools `mcp__<server>__<tool>`, with each `-` in the server name turned into `_`. */
const PREFIX = "mcp__ssh_secrets_mcp__";

/**
 * The tools `id-tools-list` marks "allow". Every other tool of the MCP server prompts: the eight marked "ask", and any
 * tool a later version adds before this list knows it.
 */
const ALLOW = new Set(["ssh_hosts", "ssh_run", "ssh_close", "api_get"]);

/** Tools the Operator can only allow once: sudo and root access are never approved for more than one call. */
const ONCE_ONLY = new Set(["ssh_run_sudo", "ssh_put_sudo", "ssh_get_sudo", "ssh_connect_root"]);

export default function approvals(pi: ExtensionAPI) {
  /** Tools the Operator allowed for this session. In memory only, so it ends when pi exits or reloads this extension (`/reload`). */
  const allowedForSession = new Set<string>();

  pi.on("tool_call", async (event, ctx) => {
    if (!event.toolName.startsWith(PREFIX)) return undefined;
    const tool = event.toolName.slice(PREFIX.length);
    if (ALLOW.has(tool) || allowedForSession.has(tool)) return undefined;
    if (!ctx.hasUI) {
      return {
        block: true,
        reason: `${tool} needs the Operator's approval, and pi has no UI to ask for it, so it was blocked. Only a pi session with a UI can approve it`,
      };
    }
    const once = "Allow once";
    const session = `Allow ${tool} for this session (until pi exits or /reload)`;
    const deny = "Deny";
    const warning =
      tool === "ssh_connect_root" ? "ROOT LOGIN: every ssh_run on this Connection runs as root without a prompt.\n\n" : "";
    const choice = await ctx.ui.select(
      `${warning}ssh-secrets-mcp wants to run ${tool}:\n\n${JSON.stringify(event.input, null, 2)}`,
      ONCE_ONLY.has(tool) ? [once, deny] : [once, session, deny],
      { blockedKind: "permission" },
    );
    if (choice === session) allowedForSession.add(tool);
    if (choice === once || choice === session) return undefined;
    return { block: true, reason: `${tool} was denied by the Operator` };
  });
}
