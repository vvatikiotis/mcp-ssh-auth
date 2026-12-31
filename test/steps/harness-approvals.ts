/**
 * Step definitions of `features/harness-setup.feature` on the approvals: the approval extension that the pi installer
 * wrote, in the stand-in for pi of `pi-session.ts`, and the `permissions` rules that the Claude Code installer wrote.
 * The tools are those that a running MCP server lists, and their default approvals those of the table of `id-tools-list`.
 */
import { join } from "node:path";
import { Given, Then } from "quickpickle";
import { expect } from "vitest";
import { onLocal, startFixture } from "../fixture.ts";
import { type Answer, loadExtensions, picking, type PiMode, type PiSession, piToolName, startPiSession } from "../pi-session.ts";
import { type DocString, onlyOne } from "./example-hosts.ts";
import { installForClaudeCode, installForPi, type InstalledForClaudeCode, type InstalledForPi } from "./harness-settings-installed.ts";
import type { ScenarioWorld } from "./servers.ts";
import { neededArguments, ONCE_ONLY } from "./tool-calls.ts";
import { readRow } from "./tools.ts";

interface Tools {
  readonly ask: ReadonlyArray<string>;
  readonly allow: ReadonlyArray<string>;
}

interface World extends ScenarioWorld {
  pi: InstalledForPi;
  claudeCode: InstalledForClaudeCode;
  tools: Tools;
  modes: ReadonlyArray<PiMode>;
}

const ADDED_LATER = ["ssh_new_tool", "ssh_run_everywhere", "ssh_hosts_add", "api_get_all"];

const NOT_OURS = [
  ...["bash", "read", "write", "edit", "grep", "find", "ls", "list_mcp_resources"],
  ...["ssh_connect", "mcp__other__ssh_connect", "mcp__ssh_secrets__ssh_connect", "mcp__ssh_secrets_mcp_2__ssh_connect"],
];

const ALLOW_ONCE = "Allow once";
const DENY = "Deny";
const allowForSession = (tool: string) => `Allow ${tool} for this session (until pi exits or /reload)`;

const closePrompt: Answer = () => undefined;

const denied = (tool: string) => `${tool} was denied by the Operator`;

const tableOfTools = async (): Promise<Tools> => {
  const feature = await onLocal((fs) => fs.readFileString(join(import.meta.dirname, "..", "..", "features", "tools.feature")));
  const scenario = onlyOne(feature.split("\n  @id-").filter((text) => /^tools-list\s/.test(text)), "scenarios id-tools-list");
  const [, ...lines] = scenario.split("\n").filter((line) => line.trim().startsWith("|"));
  const rows = lines.map((line) => readRow(line.trim().slice(1, -1).split("|").map((cell) => cell.trim())));
  const marked = (approval: string) => rows.filter((row) => row.approval === approval).map(({ name }) => name).sort();
  return { ask: marked("ask"), allow: marked("allow") };
};

const listedTools = async (world: ScenarioWorld): Promise<Tools> => {
  const tools = await tableOfTools();
  const f = await startFixture({ config: "hosts: {}\n" });
  world.context.onTestFinished(() => f.close());
  const listed = (await f.client.listTools()).tools.map(({ name }) => name).sort();
  expect([...tools.ask, ...tools.allow].sort(), "the tools of id-tools-list").toEqual(listed);
  expect(tools.ask).toHaveLength(8);
  expect(tools.allow).toHaveLength(4);
  return tools;
};

const ourName = (tool: string) => `mcp__ssh_secrets_mcp__${tool}`;

const argumentsOf = (tool: string): Record<string, unknown> => {
  const needed = neededArguments({ host: "example-host-2", address: "192.0.2.13:22", rootHost: "example-host-7", profile: "app", remote: "/srv" });
  const known = Object.entries<Record<string, unknown>>(needed).find(([name]) => name === tool);
  return { timeout: 5, ...known?.[1] };
};

const newSession = async ({ pi }: World, mode: PiMode): Promise<PiSession> =>
  startPiSession(await loadExtensions(pi.extensions), mode);

const call = (session: PiSession, tool: string, answer: Answer) => session.callTool(ourName(tool), argumentsOf(tool), answer);

const promptsOf = async (session: PiSession, during: () => Promise<unknown>) => {
  const before = session.prompts.length;
  await during();
  return session.prompts.slice(before);
};

const withApprovalExtension = async (world: World) => {
  world.pi = await installForPi(world);
  world.tools = await listedTools(world);
};

Given("the shipped settings for pi", withApprovalExtension);

Given("the approval extension of the shipped pi settings", withApprovalExtension);

Then(/^approvals come from a small pi extension of this project \(no third-party permission package\)$/, async (world: World) => {
  const { pi, tools } = world;
  const readText = (path: string) => onLocal((fs) => fs.readFileString(path));
  const files = await onLocal((fs) => fs.readDirectory(pi.extensions));
  expect(files.sort()).toEqual(["guardrails.json", "ssh-secrets-mcp-approvals.ts"]);
  const ours = await readText(join(import.meta.dirname, "..", "..", "harness", "pi", "ssh-secrets-mcp-approvals.ts"));
  expect(await readText(join(pi.extensions, "ssh-secrets-mcp-approvals.ts"))).toBe(ours);
  expect(ours).not.toMatch(/\bimport\b|\brequire\b/);

  const guardrails = JSON.stringify(pi.guardrails);
  for (const tool of [...tools.ask, ...tools.allow]) expect(guardrails, `guardrails.json, ${tool}`).not.toContain(tool);
  for (const tool of tools.ask) {
    expect(await call(await newSession(world, "interactive"), tool, picking(DENY)), tool).toBe(denied(tool));
    expect(await call(startPiSession([], "interactive"), tool, picking(DENY)), `${tool}, without the extension`).toBeUndefined();
  }
});

Then("the extension knows the MCP server's tools by the names `mcp__ssh_secrets_mcp__<tool>`", async (world: World) => {
  const [, server] = /^ {2}pi mcp add (\S+) -- /m.exec(world.pi.printed) ?? [];
  const session = await newSession(world, "interactive");
  for (const tool of world.tools.ask) {
    expect(piToolName(String(server), tool)).toBe(ourName(tool));
    expect(await session.callTool(ourName(tool), {}, picking(DENY)), tool).toBe(denied(tool));
    expect(await session.callTool(`mcp__ssh-secrets-mcp__${tool}`, {}, picking(DENY)), `${tool}, with each -`).toBeUndefined();
  }
  expect(session.prompts).toHaveLength(world.tools.ask.length);
});

Then(
  /^its `tool_call` handler asks the Operator, showing the tool arguments, before every tool marked "ask" in `id-tools-list`, and before any of the MCP server's tools not marked "allow", including tools added later$/,
  async (world: World) => {
    const session = await newSession(world, "interactive");
    for (const tool of [...world.tools.ask, ...ADDED_LATER]) {
      const prompt = onlyOne(
        await promptsOf(session, async () => {
          expect(await call(session, tool, picking(ALLOW_ONCE)), `${tool}, allowed`).toBeUndefined();
        }),
        `prompts for ${tool}`,
      );
      expect(prompt.title).toContain(`ssh-secrets-mcp wants to run ${tool}:\n`);
      for (const [name, value] of Object.entries(argumentsOf(tool))) expect(prompt.title).toContain(`"${name}": ${JSON.stringify(value)}`);
      expect(prompt.kind, tool).toBe("permission");
      expect(await call(session, tool, picking(DENY)), `${tool}, denied`).toBe(denied(tool));
    }

    const put = { host: "example-host-2", local_path: "app.conf", remote_path: "/srv/app.conf", mode: "0640" };
    const [shown] = await promptsOf(session, () => session.callTool(ourName("ssh_put"), put, picking(DENY)));
    expect(shown?.title).toBe(
      'ssh-secrets-mcp wants to run ssh_put:\n\n{\n  "host": "example-host-2",\n  "local_path": "app.conf",\n  "remote_path": "/srv/app.conf",\n  "mode": "0640"\n}',
    );

    const unasked = await promptsOf(session, async () => {
      for (const tool of world.tools.allow) expect(await call(session, tool, picking(DENY)), tool).toBeUndefined();
      for (const name of NOT_OURS) expect(await session.callTool(name, { host: "example-host-2" }, picking(DENY)), name).toBeUndefined();
    });
    expect(unasked).toEqual([]);
  },
);

Given(
  "the approval extension of the shipped pi settings asks the Operator before a tool other than those of `id-harness-setup-pi-choices-no-session`",
  withApprovalExtension,
);

const expectAskedAgain = async (session: PiSession, tool: string, options: ReadonlyArray<string>, when: string) => {
  const prompts = await promptsOf(session, async () => {
    for (const refuse of [picking(DENY), closePrompt]) expect(await call(session, tool, refuse), `${tool}, ${when}`).toBe(denied(tool));
  });
  expect(prompts.map((prompt) => prompt.options), `${tool}, ${when}`).toEqual([options, options]);
};

Then(
  /^the choices are: allow once; allow this tool for this session \(kept in memory only, until pi exits, which is also the MCP server's lifetime, or until `\/reload`\); deny$/,
  async (world: World) => {
    const tools = [...world.tools.ask.filter((tool) => !ONCE_ONLY.includes(tool)), ...ADDED_LATER];
    expect(tools).toHaveLength(8);
    for (const tool of tools) {
      const options = [ALLOW_ONCE, allowForSession(tool), DENY];
      const session = await newSession(world, "interactive");
      await expectAskedAgain(session, tool, options, "at first");
      expect(await call(session, tool, picking(ALLOW_ONCE)), `${tool}, allowed once`).toBeUndefined();
      await expectAskedAgain(session, tool, options, "after it was allowed once");

      expect(await call(session, tool, picking(allowForSession(tool))), `${tool}, allowed for the session`).toBeUndefined();
      const later = await promptsOf(session, async () => {
        for (let n = 0; n < 3; n++) expect(await call(session, tool, picking(DENY)), `${tool}, later in the session`).toBeUndefined();
      });
      expect(later).toEqual([]);
      for (const other of [...world.tools.ask, ...ADDED_LATER].filter((name) => name !== tool)) {
        expect(await call(session, other, picking(DENY)), `${other}, after ${tool} was allowed for the session`).toBe(denied(other));
      }
      await expectAskedAgain(await newSession(world, "interactive"), tool, options, "after /reload or a new start");
    }
  },
);

Given(
  "the approval extension of the shipped pi settings asks the Operator before `ssh_run_sudo`, `ssh_put_sudo`, `ssh_get_sudo` or `ssh_connect_root`",
  withApprovalExtension,
);

Then("the choices are: allow once; deny", async (world: World) => {
  const session = await newSession(world, "interactive");
  for (const tool of ["ssh_run_sudo", "ssh_put_sudo", "ssh_get_sudo", "ssh_connect_root"]) {
    await expectAskedAgain(session, tool, [ALLOW_ONCE, DENY], "at first");
    expect(await call(session, tool, picking(ALLOW_ONCE)), `${tool}, allowed once`).toBeUndefined();
    await expectAskedAgain(session, tool, [ALLOW_ONCE, DENY], "after it was allowed once");
  }
});

Given(/^pi runs with no interactive screen \(print or JSON mode\)$/, (world: World) => {
  world.modes = ["print", "json"];
});

Then("every tool that would ask is blocked", async (world: World) => {
  expect(world.modes).toHaveLength(2);
  for (const mode of world.modes) {
    const session = await newSession(world, mode);
    for (const tool of [...world.tools.ask, ...ADDED_LATER]) {
      expect(await call(session, tool, picking(ALLOW_ONCE)), `${tool}, ${mode}`).toBe(
        `${tool} needs the Operator's approval, and pi has no UI to ask for it, so it was blocked. Only a pi session with a UI can approve it`,
      );
    }
    for (const tool of world.tools.allow) expect(await call(session, tool, picking(DENY)), `${tool}, ${mode}`).toBeUndefined();
  }
});

Given("the approval extension of the shipped pi settings asks before `ssh_connect_root`", withApprovalExtension);

Then("the prompt starts with a prominent warning:", async (world: World, warning: DocString) => {
  const session = await newSession(world, "interactive");
  const [prompt] = await promptsOf(session, () => call(session, "ssh_connect_root", picking(DENY)));
  expect(prompt?.title.split("\n").slice(0, 3)).toEqual([String(warning), "", "ssh-secrets-mcp wants to run ssh_connect_root:"]);
  for (const tool of [...world.tools.ask, ...ADDED_LATER].filter((name) => name !== "ssh_connect_root")) {
    const other = onlyOne(await promptsOf(session, () => call(session, tool, picking(DENY))), `prompts for ${tool}`);
    expect(other.title, tool).not.toContain("ROOT LOGIN");
  }
});

Given("the shipped settings for Claude Code", async (world: World) => {
  world.claudeCode = await installForClaudeCode(world);
  world.tools = await listedTools(world);
});

Then(
  /^approvals are `permissions` rules in `settings\.json` \(`allow`\/`ask` per `mcp__ssh-secrets-mcp__<tool>`, with the MCP server registered in Claude Code under the name `ssh-secrets-mcp`\)$/,
  ({ claudeCode, tools }: World) => {
    const { allow, ask, deny } = claudeCode.settings.permissions;
    const rules = (names: ReadonlyArray<string>) => names.map((name) => `mcp__ssh-secrets-mcp__${name}`);
    expect([...allow].sort()).toEqual(rules(tools.allow));
    expect([...ask].sort()).toEqual(rules(tools.ask));
    expect(deny.filter((rule) => !/^(Read|Edit)\(/.test(rule))).toEqual([]);
    const [, name] = /^ {2}claude mcp add --scope user (\S+) -- /m.exec(claudeCode.printed) ?? [];
    expect(name).toBe("ssh-secrets-mcp");
  },
);
