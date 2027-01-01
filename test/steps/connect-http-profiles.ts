/**
 * Step definitions of `features/connect.feature` on the warning about API profiles that use `http`. Each tool that opens a
 * Connection is tried on a server of its own, whose config file mixes the profiles that get a line with those that get none.
 */
import { Given, Then, When } from "quickpickle";
import { expect } from "vitest";
import { textOf } from "../fixture.ts";
import { onExampleHost2 } from "./api-calls.ts";
import { EXAMPLE_PROFILE, type Fields, profileText } from "./config.ts";
import { type ConnectWorld, connectTo, everyHostKey, HOST, LOGINS, startSide, startUsers } from "./connect-hosts.ts";
import type { DocString } from "./example-hosts.ts";

interface Opened {
  readonly tool: string;
  /** The line that says the Connection is open, as a Host without API profiles gives it. */
  readonly connected: string;
  readonly lines: ReadonlyArray<string>;
}

interface World extends ConnectWorld {
  api: string;
  opened: ReadonlyArray<Opened>;
}

const OTHER_HOST = "example-host-3";
const BEARER = "{ type: bearer, entry: api/app }";

const onOtherHost = (name: string, fields: Fields) => profileText(name, { host: OTHER_HOST, auth: BEARER, deny_paths: "[]", ...fields });

const WARNED = [
  { name: "z-first", url: "http://localhost:9090/api" },
  { name: EXAMPLE_PROFILE, url: "http://localhost:8080" },
  { name: "a-last", url: "HTTP://LOCALHOST" },
] as const;

const NOT_WARNED = ["with-https", "bad", "on-another-host"] as const;

Given("a usable API profile of the Host has an `http` `base_url`", (world: World) => {
  const [first, example, last] = WARNED;
  const [https, bad, other] = NOT_WARNED;
  world.api = [
    onExampleHost2(first.name, first.url, {}),
    onExampleHost2(https, "https://localhost:8443", {}),
    onExampleHost2(example.name, example.url, {}),
    onExampleHost2(bad, "http://localhost:8081", { deny_paths: undefined }),
    onOtherHost(other, { base_url: "http://localhost:8082" }),
    onExampleHost2(last.name, last.url, {}),
  ].join("");
});

When("`ssh_connect` opens a Connection to the Host", async (world: World) => {
  const docker = await startUsers(world);
  const opened: Opened[] = [];
  for (const login of LOGINS) {
    const sshConfig = docker.hostBlock(HOST, login.user) + docker.hostBlock(OTHER_HOST, login.user) + everyHostKey(docker.clientKey);
    const side = await startSide(world, login, [HOST, OTHER_HOST], sshConfig, { config: `hosts:\n  ${HOST}: { sudo: true }\n  ${OTHER_HOST}: { sudo: true }\napi:\n${world.api}` });
    const result = await connectTo(side, HOST);
    expect(result.isError ?? false, `${login.tool}: ${textOf(result)}`).toBe(false);
    const connected = `Connected to '${HOST}' as ${login.user} (address ${docker.address}; login: keys).`;
    opened.push({ tool: login.tool, connected, lines: textOf(result).split("\n") });
  }
  world.opened = opened;
});

Then("its result ends with a warning for the Operator, one line for each such profile, in the order of the config file", ({ opened }: World) => {
  expect(opened).toHaveLength(LOGINS.length);
  for (const { tool, connected, lines } of opened) {
    const [first, ...warnings] = lines;
    expect(first, tool).toBe(connected);
    expect(warnings.map((line) => line.split(" The MCP server ")[0]), tool).toEqual(
      WARNED.map(({ name, url }) => `Warning for the Operator: API profile '${name}' uses http (${url}).`),
    );
  }
});

Then("an `https` profile, a bad profile and a profile of another Host get no warning", ({ opened }: World) => {
  for (const { tool, lines } of opened) for (const name of NOT_WARNED) expect(lines.join("\n"), tool).not.toContain(name);
});

Then("for the API profile `example-host-2-app` at `http:\\/\\/localhost:8080` the line is:", ({ opened }: World, line: DocString) => {
  for (const { tool, lines } of opened) expect(lines, tool).toContain(line.toString());
});
