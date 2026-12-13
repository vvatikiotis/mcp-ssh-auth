import { afterEach, describe, expect, test } from "vitest";
import { type Fixture, startFixture, textOf } from "./fixture.ts";

let fixture: Fixture | undefined;
afterEach(async () => {
  await fixture?.close();
  fixture = undefined;
});

describe("tool list", () => {
  test("ssh_hosts is listed with readOnlyHint", async () => {
    fixture = await startFixture({ config: "hosts: {}\n" });
    const { tools } = await fixture.client.listTools();
    const sshHosts = tools.find((t) => t.name === "ssh_hosts");
    expect(sshHosts?.annotations?.readOnlyHint).toBe(true);
  });
});

describe("config file errors", () => {
  test("a missing config file fails every tool call, naming the file", async () => {
    fixture = await startFixture({ config: null });
    const result = await fixture.callTool("ssh_hosts");
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(
      `${fixture.configFile}: the file is missing. Fix the file and restart the MCP server.`,
    );
  });

  test("a file that is not valid YAML fails every tool call, naming the file and the problem", async () => {
    fixture = await startFixture({ config: "hosts:\n  vm8: { sudo: true\n" });
    const text = textOf(await fixture.callTool("ssh_hosts"));
    expect(text).toMatch(new RegExp(`^${escape(fixture.configFile)}: not valid YAML: .*line 3`, "s"));
    expect(text).toMatch(/Fix the file and restart the MCP server\.$/);
  });

  test("a key given twice is not valid YAML", async () => {
    fixture = await startFixture({ config: "hosts:\n  vm8: { sudo: true }\n  vm8: { sudo: false }\n" });
    const text = textOf(await fixture.callTool("ssh_hosts"));
    expect(text).toMatch(new RegExp(`^${escape(fixture.configFile)}: not valid YAML: `));
  });

  test.each([
    ["no hosts: section", "api: {}\n", "hosts: missing"],
    ["an empty file", "", "hosts: missing"],
    ["a file that is a list", "- vm8\n", "the file must be a YAML mapping"],
    ["hosts: not a mapping", "hosts: [vm8]\n", "hosts: must be a mapping"],
    ["an entry that is not a mapping", "hosts:\n  vm8: true\n", "hosts.vm8: must be a mapping"],
    ["a missing sudo", "hosts:\n  vm8: {}\n", "hosts.vm8.sudo: missing"],
    ["a sudo that is not a boolean", "hosts:\n  vm8: { sudo: yes please }\n", "hosts.vm8.sudo: must be true or false"],
    ["an unknown field", "hosts:\n  vm8: { sudo: true, address: 10.0.0.1 }\n", "hosts.vm8.address: unknown field"],
    ["an alias starting with -", "hosts:\n  -oProxyCommand=x: { sudo: true }\n", "hosts.-oProxyCommand=x: not a valid Host alias"],
    ["an alias with a wildcard", "hosts:\n  'vm*': { sudo: true }\n", "hosts.vm*: not a valid Host alias"],
    ["an alias with a space", "hosts:\n  'vm 8': { sudo: true }\n", "hosts.vm 8: not a valid Host alias"],
  ])("%s fails every tool call, naming the field and the problem", async (_name, config, problem) => {
    fixture = await startFixture({ config });
    const result = await fixture.callTool("ssh_hosts");
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe(`${fixture.configFile}: ${problem}. Fix the file and restart the MCP server.`);
  });
});

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const sshConfig = `
Host vm8
  HostName 10.1.2.3
  User egov

Host ldap1
  HostName ldap1.example.test
  Port 2222
  User admin
  ProxyJump bastion
  IdentityFile ~/.ssh/id_ldap
`;

const hostsOf = async (f: Fixture) => {
  const result = await f.callTool("ssh_hosts");
  expect(result.isError).toBeFalsy();
  return JSON.parse(textOf(result)) as unknown;
};

describe("ssh_hosts", () => {
  test("returns one entry per Allowlist alias with its Route, sudo, login method and Connection", async () => {
    fixture = await startFixture({
      config: "hosts:\n  vm8: { sudo: true }\n  ldap1: { sudo: false }\n",
      sshConfig,
      passEntries: ["egov/vm8/egov", "egov/vm8/root", "other/vm9/egov"],
    });
    expect(await hostsOf(fixture)).toEqual([
      {
        host: "vm8",
        login_user: "egov",
        address: "10.1.2.3:22",
        sudo_allowed: true,
        login_method: "keys then password",
        pass_entry: "egov/vm8/egov",
        connection_open: false,
      },
      {
        host: "ldap1",
        login_user: "admin",
        address: "ldap1.example.test:2222",
        via: "bastion",
        sudo_allowed: false,
        login_method: "key-only",
        pass_entry: null,
        connection_open: false,
      },
    ]);
  });
});
