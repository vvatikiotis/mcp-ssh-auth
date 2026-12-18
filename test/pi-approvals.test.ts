import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, expect, test } from "vitest";
import approvals from "../harness/pi/ssh-secrets-mcp-approvals.ts";

const root = join(import.meta.dirname, "..");

/** The rows of the table in SPEC.md "Tools and default approvals": tool name and default approval. */
async function approvalsTable(): Promise<Array<{ tool: string; approval: string }>> {
  const spec = await readFile(join(root, "SPEC.md"), "utf8");
  const section = spec.split("### Tools and default approvals")[1]?.split("\n### ")[0] ?? "";
  const rows = section
    .split("\n")
    .map((line) => /^\| `([a-z_]+)[(`].*\| (allow|ask) \|$/.exec(line))
    .filter((m) => m !== null);
  return rows.map((m) => ({ tool: m[1]!, approval: m[2]! }));
}

/** pi's name for a tool of the MCP server. */
const piName = (tool: string) => `mcp__ssh_secrets_mcp__${tool}`;

interface Prompt {
  title: string;
  options: string[];
  blockedKind: string | undefined;
}

type Handler = (event: { toolName: string; input: Record<string, unknown> }, ctx: unknown) => Promise<unknown>;

let toolCall: Handler;
let prompts: Prompt[];
/** What the Operator picks at each prompt: a function of the offered options; undefined means Escape. */
let answer: (options: string[]) => string | undefined;

beforeEach(() => {
  const handlers = new Map<string, Handler>();
  approvals({ on: (event: string, handler: Handler) => void handlers.set(event, handler) } as never);
  toolCall = handlers.get("tool_call")!;
  prompts = [];
  answer = () => undefined;
});

const ctx = (hasUI = true) => ({
  hasUI,
  ui: {
    select: async (title: string, options: string[], opts?: { blockedKind?: string }) => {
      prompts.push({ title, options, blockedKind: opts?.blockedKind });
      return answer(options);
    },
  },
});

const call = (tool: string, input: Record<string, unknown> = {}, hasUI = true) =>
  toolCall({ toolName: piName(tool), input }, ctx(hasUI));

const pick = (prefix: string) => (options: string[]) => options.find((o) => o.startsWith(prefix));

test("an ask tool prompts the Operator, showing its arguments, and runs when allowed once", async () => {
  answer = pick("Allow once");
  const result = await call("ssh_connect", { host: "example-host-2", address: "192.0.2.13:22" });
  expect(result).toBeUndefined();
  expect(prompts).toHaveLength(1);
  expect(prompts[0]!.title).toContain("ssh_connect");
  expect(prompts[0]!.title).toContain('"host": "example-host-2"');
  expect(prompts[0]!.title).toContain('"address": "192.0.2.13:22"');
  expect(prompts[0]!.blockedKind).toBe("permission");
});

test("the SPEC.md approvals table lists the twelve tools", async () => {
  // Guards the parser: if the table's layout changes, this fails instead of the next tests passing on nothing.
  expect((await approvalsTable()).length).toBe(12);
});

test("every tool the SPEC.md table marks ask prompts; every tool it marks allow runs without a prompt", async () => {
  answer = pick("Allow once");
  for (const { tool, approval } of await approvalsTable()) {
    prompts = [];
    expect(await call(tool, { host: "h" }), tool).toBeUndefined();
    expect(prompts.length, tool).toBe(approval === "ask" ? 1 : 0);
  }
});

test("the harness's tools and other MCP servers' tools pass through without a prompt", async () => {
  for (const toolName of ["bash", "read", "mcp__other__ssh_connect", "ssh_connect"]) {
    expect(await toolCall({ toolName, input: {} }, ctx())).toBeUndefined();
  }
  expect(prompts).toEqual([]);
});

test("an ask tool offers allow once, allow for this session and deny", async () => {
  await call("ssh_put", { host: "h", local_path: "a", remote_path: "/b" });
  expect(prompts[0]!.options).toEqual(["Allow once", "Allow ssh_put for this session (until pi exits or /reload)", "Deny"]);
});

test("deny, or closing the prompt, blocks the call and tells the agent the Operator denied it", async () => {
  for (const choice of [pick("Deny"), () => undefined]) {
    answer = choice;
    expect(await call("api_write", { profile: "p", method: "POST", path: "/x" })).toEqual({
      block: true,
      reason: "api_write was denied by the Operator",
    });
  }
});

test("allow for this session lets later calls of that tool run without a prompt, and only that tool", async () => {
  answer = pick("Allow ssh_get");
  expect(await call("ssh_get", { host: "h", remote_path: "/a", local_path: "a" })).toBeUndefined();
  expect(await call("ssh_get", { host: "h", remote_path: "/b", local_path: "b" })).toBeUndefined();
  expect(prompts).toHaveLength(1);

  answer = pick("Deny");
  expect(await call("ssh_put", { host: "h", local_path: "a", remote_path: "/a" })).toMatchObject({ block: true });
  expect(prompts).toHaveLength(2);
});

test("the _sudo tools and ssh_connect_root offer only allow once and deny, and prompt on every call", async () => {
  answer = pick("Allow once");
  for (const tool of ["ssh_run_sudo", "ssh_put_sudo", "ssh_get_sudo", "ssh_connect_root"]) {
    prompts = [];
    await call(tool, { host: "h" });
    await call(tool, { host: "h" });
    expect(prompts.map((p) => p.options), tool).toEqual([
      ["Allow once", "Deny"],
      ["Allow once", "Deny"],
    ]);
  }
});

test("the ssh_connect_root prompt starts with the ROOT LOGIN warning; other prompts do not", async () => {
  await call("ssh_connect_root", { host: "h", address: "h.example:22" });
  await call("ssh_connect", { host: "h", address: "h.example:22" });
  const warning = "ROOT LOGIN: every ssh_run on this Connection runs as root without a prompt.";
  expect(prompts[0]!.title.startsWith(warning)).toBe(true);
  expect(prompts[1]!.title).not.toContain("ROOT LOGIN");
});

test("with no UI to ask the Operator (print or JSON mode), an ask tool is blocked without a prompt", async () => {
  answer = pick("Allow once");
  expect(await call("ssh_connect", { host: "h" }, false)).toEqual({
    block: true,
    reason: "ssh_connect needs the Operator's approval, and pi has no UI to ask for it, so it was blocked. Only a pi session with a UI can approve it",
  });
  expect(prompts).toEqual([]);
});

test("a tool of the MCP server that the SPEC.md table does not list prompts, so a new tool is never allowed silently", async () => {
  await call("ssh_new_tool", { host: "h" });
  expect(prompts.map((p) => p.options)).toEqual([["Allow once", "Allow ssh_new_tool for this session (until pi exits or /reload)", "Deny"]]);
});
