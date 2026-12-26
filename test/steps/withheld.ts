/** Step definitions of `features/withheld.feature`. */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { Given, Then } from "quickpickle";
import { expect } from "vitest";
import { connectExampleHost4, GUI_PINENTRY, type Respond, startApiFixture, withFakePass } from "../api-server.ts";
import { PWUSER_PASSWORD } from "../docker-sshd.ts";
import { type Fixture, startFixture, textOf } from "../fixture.ts";
import { dockerSshd, localSshd, type ScenarioWorld, testApi } from "./servers.ts";

/** One call whose raw result held `leaked`, or began with `leaked` after the cut. */
interface Tried {
  readonly name: string;
  readonly leaked: string;
  readonly result: CallToolResult;
}

interface World extends ScenarioWorld {
  tried: ReadonlyArray<Tried>;
}

const CLIENT_SECRET = "Client-Secret-77";
/** base64 of "ssh-secrets-mcp:Client-Secret-77", as the token request sends it. */
const CLIENT_SECRET_BASIC = "c3NoLXNlY3JldHMtbWNwOkNsaWVudC1TZWNyZXQtNzc=";
const ACCESS_TOKEN = "Access-Token-1";

/** Printed around each leak: a result with either one carries a part of the raw result. */
const LEFT = "text-on-the-left";
const RIGHT = "text-on-the-right";
const around = (leaked: string) => `${LEFT} ${leaked} ${RIGHT}`;

/** Runs `use` with the MCP server `f`, then closes it. */
const closing = async <A>(f: Fixture, use: (f: Fixture) => Promise<A>): Promise<A> => {
  try {
    return await use(f);
  } finally {
    await f.close();
  }
};

interface SudoCase {
  readonly name: string;
  readonly leaked: string;
  readonly command: string;
}

/** Runs each command with `ssh_run_sudo` on the Docker sshd. A leak closes the Connection, so each opens it when it is not open. */
const trySudo = async (world: World, cases: ReadonlyArray<SudoCase>): Promise<Tried[]> => {
  const sshd = await dockerSshd(world);
  return withFakePass(`${PWUSER_PASSWORD}\n`, async (passPath) => {
    const fixture = await startFixture({
      config: `hosts:\n  example-host-5: { sudo: true }\npass_path: ${passPath}\n`,
      // pwuser accepts no key, so the login uses the password. `Host *`: the test key, never one of ~/.ssh or an agent.
      sshConfig: `${sshd.hostBlock("example-host-5", "pwuser")}Host *\n  IdentityFile ${sshd.clientKey}\n  IdentitiesOnly yes\n`,
      passEntries: ["example-host-5/pwuser"],
      gpgAgentConf: GUI_PINENTRY,
    });
    return closing(fixture, async (f) => {
      const tried: Tried[] = [];
      for (const { name, leaked, command } of cases) {
        const connected = await f.callTool("ssh_connect", { host: "example-host-5", address: sshd.address });
        expect(textOf(connected)).toMatch(/^(Connected|REFUSED: a Connection) to 'example-host-5'/);
        tried.push({ name, leaked, result: await f.callTool("ssh_run_sudo", { host: "example-host-5", command }) });
      }
      return tried;
    });
  });
};

interface ApiCase {
  readonly name: string;
  readonly leaked: string;
  /** Which request gets the `status` and `body`; the token request otherwise succeeds. */
  readonly from: "token endpoint" | "API";
  readonly status: number;
  readonly body: string;
}

/** Calls the API once for each case, each with its own `client_credentials` API profile: a leak blocks the profile. */
const tryApi = async (cases: ReadonlyArray<ApiCase>): Promise<Tried[]> => {
  const [sshd, api] = await Promise.all([localSshd(), testApi()]);
  const profiles = cases.map(
    (_, i) =>
      `  case-${i}:\n    host: example-host-4\n    base_url: http://localhost:${api.port}\n    auth:\n      type: client_credentials\n` +
      `      token_path: /token/${i}\n      client_id: ssh-secrets-mcp\n      entry: api/kc\n    deny_paths: []\n`,
  );
  const answer: Respond = (req, res) => {
    const [, kind, index] = req.url.split("/");
    const tried = cases[Number(index)];
    if (tried === undefined) throw new Error(`no case for ${req.url}`);
    if (kind === "token" && tried.from === "API") {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ access_token: ACCESS_TOKEN, token_type: "Bearer", expires_in: 3600 }));
      return;
    }
    res.statusCode = tried.status;
    res.end(tried.body);
  };
  api.respond = answer;
  return withFakePass(`${CLIENT_SECRET}\n`, async (passPath) =>
    closing(await startApiFixture(sshd, passPath, profiles.join("")), async (f) => {
      await connectExampleHost4(f, sshd);
      const tried: Tried[] = [];
      for (const [i, { name, leaked }] of cases.entries()) {
        tried.push({ name, leaked, result: await f.callTool("api_get", { profile: `case-${i}`, path: `/api/${i}` }) });
      }
      return tried;
    }),
  );
};

const expectWithheld = ({ name, result }: Tried) => {
  expect(textOf(result), name).toMatch(/Output withheld/);
  expect(textOf(result), name).toMatch(/contained (the sudo password|a Credential or Access token) used in this call/);
  expect(result.isError, name).toBe(true);
};

Given(
  /^any result(?: \(output, response body, error text\))? contains any form of a Credential or Access token used in that call$/,
  async (world: World) => {
    const fromSudo = await trySudo(world, [
      { name: "sudo output", leaked: PWUSER_PASSWORD, command: `echo '${around(PWUSER_PASSWORD)}'` },
      { name: "sudo error text", leaked: PWUSER_PASSWORD, command: `echo '${around(PWUSER_PASSWORD)}' >&2; exit 1` },
    ]);
    const body = (name: string, leaked: string): ApiCase => ({ name, leaked, from: "API", status: 200, body: around(leaked) });
    const fromApi = await tryApi([
      body("a response body with the client secret", CLIENT_SECRET),
      body("a response body with the client secret's base64 form", CLIENT_SECRET_BASIC),
      body("a response body with the Access token", ACCESS_TOKEN),
      { ...body("the error text of the API", ACCESS_TOKEN), status: 403 },
      { ...body("the error text of the token endpoint", CLIENT_SECRET), from: "token endpoint", status: 400 },
    ]);
    world.tried = [...fromSudo, ...fromApi];
  },
);

Then("the MCP server returns none of it", (world: World) => {
  for (const { name, leaked, result } of world.tried) expect(textOf(result), name).not.toContain(leaked);
});

Then(
  "the call fails with an error saying the output was withheld because it contained a Credential or Access token",
  (world: World) => {
    for (const tried of world.tried) expectWithheld(tried);
  },
);

Then("the Credential or Access token is never replaced by a placeholder or removed silently", (world: World) => {
  for (const tried of world.tried) {
    // A placeholder or a silent removal leaves the text around the leak.
    expect(textOf(tried.result), tried.name).not.toContain(LEFT);
    expect(textOf(tried.result), tried.name).not.toContain(RIGHT);
    expectWithheld(tried);
  }
});

/** The agent gets the last 50 KB of the output, or the last 2000 lines: in both, the cut leaves `suffix` first. */
const KEPT_BYTES = 51_200;
const sudoCutBefore = (suffix: string) => `printf 'zzzz${suffix}'; head -c ${KEPT_BYTES - suffix.length} /dev/zero | tr '\\0' y`;
const bodyCutBefore = (suffix: string) => `cut away\n${suffix}${Array.from({ length: 2000 }, (_, i) => `line ${i}`).join("\n")}`;

Given("the output was truncated", async (world: World) => {
  const suffixes = (secret: string) => [secret.slice(-4), secret.slice(-3)];
  const fromSudo = await trySudo(
    world,
    suffixes(PWUSER_PASSWORD).map((leaked) => ({ name: `sudo output that starts with ${leaked}`, leaked, command: sudoCutBefore(leaked) })),
  );
  const fromApi = await tryApi(
    suffixes(ACCESS_TOKEN).map((leaked) => ({
      name: `a response body that starts with ${leaked}`,
      leaked,
      from: "API",
      status: 200,
      body: bodyCutBefore(leaked),
    })),
  );
  world.tried = [...fromSudo, ...fromApi];
});

Then(
  "it is also withheld if it starts with a suffix of that Credential or Access token of at least {int} characters",
  (world: World, atLeast: number) => {
    for (const tried of world.tried) {
      if (tried.leaked.length >= atLeast) {
        expectWithheld(tried);
      } else {
        expect(tried.result.isError ?? false, tried.name).toBe(false);
        expect(textOf(tried.result), tried.name).toMatch(new RegExp(`\\[Output truncated: [^\\]]*\\]\\n${tried.leaked}`));
      }
    }
  },
);
