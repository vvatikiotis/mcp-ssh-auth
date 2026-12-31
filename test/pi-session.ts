/**
 * How pi 1.12.0 (`@earendil-works/pi-coding-agent`) loads an extension and asks it about a tool call, for the tests of
 * the shipped approval extension: `core/extensions/loader.js` imports each `.ts` file of the extensions folder anew at
 * the start and at each `/reload` and calls its default export; `core/extensions/runner.js` awaits the `tool_call`
 * handlers in turn, and the first `block` refuses the call. Print and JSON mode give pi no screen
 * (`modes/print-mode.js`): `hasUI` is false, and `select` answers undefined, as it does when a prompt is closed.
 * `createMcpToolName` of `@earendil-works/pi-mcp` names the tools.
 */
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type approvals from "../harness/pi/ssh-secrets-mcp-approvals.ts";
import { onLocal } from "./fixture.ts";

type Extension = typeof approvals;
type Handler = Parameters<Parameters<Extension>[0]["on"]>[1];

/** A prompt that pi showed. */
export interface Prompt {
  readonly title: string;
  readonly options: ReadonlyArray<string>;
  readonly kind: string | undefined;
}

/** What the Operator does at a prompt with these options: the option picked, or undefined for a prompt that is closed. */
export type Answer = (options: ReadonlyArray<string>) => string | undefined | Promise<string | undefined>;

export interface PiSession {
  /** Every prompt so far. */
  readonly prompts: ReadonlyArray<Prompt>;
  /** Call a tool by pi's name for it; the reason of the block, or undefined when the tool runs. */
  readonly callTool: (toolName: string, input: Record<string, unknown>, answer: Answer) => Promise<string | undefined>;
}

/** pi's modes: only the interactive one has a screen. */
export type PiMode = "interactive" | "print" | "json";

/** pi's name for a tool of the MCP server registered as `server`; names of more than 64 characters, which pi shortens, are left out. */
export const piToolName = (server: string, tool: string): string => `mcp__${server}__${tool}`.replace(/[^A-Za-z0-9_]/g, "_");

/** Picks the one option that starts with `choice`. */
export const picking =
  (choice: string): Answer =>
  (options) => {
    const [option, ...others] = options.filter((one) => one.startsWith(choice));
    if (option === undefined || others.length > 0) throw new Error(`not one option starts with '${choice}': ${options.join(", ")}`);
    return option;
  };

/** A session of pi with these extensions. */
export const startPiSession = (extensions: ReadonlyArray<Extension>, mode: PiMode): PiSession => {
  const handlers: Handler[] = [];
  for (const extension of extensions) extension({ on: (_event, handler) => void handlers.push(handler) });
  const prompts: Prompt[] = [];
  const callTool = async (toolName: string, input: Record<string, unknown>, answer: Answer) => {
    const event = { type: "tool_call", toolCallId: "call-1", toolName, input };
    const select = async (title: string, options: string[], opts?: { readonly blockedKind?: string }) => {
      if (mode !== "interactive") return undefined;
      prompts.push({ title, options, kind: opts?.blockedKind });
      return answer(options);
    };
    for (const handler of handlers) {
      const result = await handler(event, { hasUI: mode === "interactive", ui: { select } });
      if (result?.block) return result.reason;
    }
    return undefined;
  };
  return { prompts, callTool };
};

const isExtension = (value: unknown): value is Extension => typeof value === "function";

let loads = 0;

/** The extensions in the folder `extensions`, each loaded anew: a `.ts` file whose default export is not a function fails. */
export const loadExtensions = async (extensions: string): Promise<ReadonlyArray<Extension>> => {
  const files = (await onLocal((fs) => fs.readDirectory(extensions))).filter((name) => name.endsWith(".ts"));
  return Promise.all(
    files.map(async (name) => {
      loads += 1;
      const module: unknown = await import(/* @vite-ignore */ `${pathToFileURL(join(extensions, name)).href}?load=${loads}`);
      const extension = typeof module === "object" && module !== null && "default" in module ? module.default : undefined;
      if (!isExtension(extension)) throw new Error(`${name} has no function as its default export`);
      return extension;
    }),
  );
};
