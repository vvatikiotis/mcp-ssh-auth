/** Step definitions of `features/withheld.feature`. */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { Given, Then } from "quickpickle";
import { expect } from "vitest";
import { connectExampleHost4, GUI_PINENTRY, type Respond, startApiFixture, withFakePass } from "../api-server.ts";
import { PWUSER_PASSWORD } from "../docker-sshd.ts";
import { type Fixture, startFixture, textOf } from "../fixture.ts";
import { dockerSshd, localSshd, type ScenarioWorld, testApi } from "./servers.ts";

interface Tried {
  readonly name: string;
  readonly leaked: string;
  readonly result: CallToolResult;
}

interface World extends ScenarioWorld {
  tried: ReadonlyArray<Tried>;
  /** Calls whose result holds no Credential or Access token, and that must work. */
  notLeaked: ReadonlyArray<Tried>;
}

const CLIENT_SECRET = "Client-Secret-77";
const CLIENT_ID_AND_SECRET_BASE64 = "c3NoLXNlY3JldHMtbWNwOkNsaWVudC1TZWNyZXQtNzc=";
const ACCESS_TOKEN = "Access-Token-1";

const TEXT_BEFORE_LEAK = "text-ahead-of-it";
const TEXT_AFTER_LEAK = "text-behind-it";
const around = (leaked: string) => `${TEXT_BEFORE_LEAK} ${leaked} ${TEXT_AFTER_LEAK}`;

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
  readonly tool: "ssh_run_sudo" | "ssh_get_sudo";
  readonly args: Readonly<Record<string, string>>;
}

const prints = (name: string, leaked: string, command: string): SudoCase => ({ name, leaked, tool: "ssh_run_sudo", args: { command } });

const trySudo = async (world: World, cases: ReadonlyArray<SudoCase>): Promise<Tried[]> => {
  const sshd = await dockerSshd(world);
  return withFakePass(`${PWUSER_PASSWORD}\n`, async (passPath) => {
    const fixture = await startFixture({
      config: `hosts:\n  example-host-5: { sudo: true }\npass_path: ${passPath}\n`,
      sshConfig: `${sshd.hostBlock("example-host-5", "pwuser")}Host *\n  IdentityFile ${sshd.clientKey}\n  IdentitiesOnly yes\n`,
      passEntries: ["example-host-5/pwuser"],
      gpgAgentConf: GUI_PINENTRY,
    });
    return closing(fixture, async (f) => {
      const tried: Tried[] = [];
      for (const { name, leaked, tool, args } of cases) {
        const connected = await f.callTool("ssh_connect", { host: "example-host-5", address: sshd.address });
        expect(textOf(connected), `${name}: a leak before it closed the Connection`).toMatch(/^Connected to 'example-host-5'/);
        tried.push({ name, leaked, result: await f.callTool(tool, { host: "example-host-5", ...args }) });
      }
      return tried;
    });
  });
};

interface ApiCase {
  readonly name: string;
  readonly leaked: string;
  readonly from: "token endpoint" | "API";
  readonly status: number;
  readonly body: string;
}

const tryApi = async (clientSecret: string, cases: ReadonlyArray<ApiCase>): Promise<Tried[]> => {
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
  return withFakePass(`${clientSecret}\n`, async (passPath) =>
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

const body = (name: string, leaked: string): ApiCase => ({ name, leaked, from: "API", status: 200, body: around(leaked) });

const expectWithheld = ({ name, result }: Tried) => {
  expect(textOf(result), name).toMatch(/Output withheld/);
  expect(textOf(result), name).toMatch(/contain(?:ed|s) (the sudo password|a Credential or Access token) used in this call/);
  expect(result.isError, name).toBe(true);
};

Given(
  /^any result(?: \(output, response body, error text\))? contains any form of a Credential or Access token used in that call$/,
  async (world: World) => {
    const fromSudo = await trySudo(world, [
      prints("sudo output", PWUSER_PASSWORD, `echo '${around(PWUSER_PASSWORD)}'`),
      prints("sudo error text", PWUSER_PASSWORD, `echo '${around(PWUSER_PASSWORD)}' >&2; exit 1`),
    ]);
    const fromApi = await tryApi(CLIENT_SECRET, [
      body("a response body with the client secret", CLIENT_SECRET),
      body("a response body with the client secret's base64 form", CLIENT_ID_AND_SECRET_BASE64),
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
    expect(textOf(tried.result), tried.name).not.toContain(TEXT_BEFORE_LEAK);
    expect(textOf(tried.result), tried.name).not.toContain(TEXT_AFTER_LEAK);
    expectWithheld(tried);
  }
});

const KEPT_BYTES = 51_200;
const sudoCutBefore = (suffix: string) => `printf %s 'zzzz${suffix}'; head -c ${KEPT_BYTES - suffix.length} /dev/zero | tr '\\0' y`;
/** A body whose first line is cut away, so that the text for the agent starts with `suffix`. */
export const bodyCutBefore = (suffix: string) => `cut away\n${suffix}${Array.from({ length: 2000 }, (_, i) => `line ${i}`).join("\n")}`;

const cutBody = (leaked: string): ApiCase => ({ ...body(`a response body that starts with ${leaked}`, leaked), body: bodyCutBefore(leaked) });

Given("the output was truncated", async (world: World) => {
  const suffixes = (secret: string) => [secret.slice(-4), secret.slice(-3)];
  const fromSudo = await trySudo(
    world,
    suffixes(PWUSER_PASSWORD).map((leaked) => prints(`sudo output that starts with ${leaked}`, leaked, sudoCutBefore(leaked))),
  );
  const fromApi = await tryApi(
    CLIENT_SECRET,
    suffixes(ACCESS_TOKEN).map(cutBody),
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

const SECRET_WITH_ESCAPES = String.raw`Ab"c\d/e+ä😀9~`;
const ITS_BASE64_FORM = "c3NoLXNlY3JldHMtbWNwOkFiJTIyYyU1Q2QlMkZlJTJCJUMzJUE0JUYwJTlGJTk4JTgwOSU3RQ==";
const SECRET_LIKE_AN_ESCAPE = String.raw`\u0041\"b\\c/\9`;

const ESCAPED: ReadonlyArray<ApiCase> = [
  body("plain text with a backslash in the secret", SECRET_WITH_ESCAPES),
  body("as JSON.stringify writes it", String.raw`Ab\"c\\d/e+ä😀9~`),
  body("with each short escape", String.raw`Ab\"c\\d\/e+ä😀9~`),
  body("one escape in lower case", String.raw`Ab"c\d/e\u002bä😀9~`),
  body("one escape in capitals", String.raw`Ab"c\d/e\u002Bä😀9~`),
  body("one escape outside ASCII", String.raw`Ab"c\d/e+\u00E4😀9~`),
  body("two escapes for one character", String.raw`Ab"c\d/e+ä\uD83D\uDe009~`),
  body("the first and the last character", String.raw`\u0041b"c\d/e+ä😀9\u007E`),
  body("every character", String.raw`\u0041\u0062\u0022\u0063\u005c\u0064\u002f\u0065\u002b\u00e4\ud83d\ude00\u0039\u007e`),
  body("behind a backslash", String.raw`\\u0041b"c\d/e+ä😀9~`),
  body("plain text that ends an escape", String.raw`\u00Ab"c\d/e+ä😀9~`),
  body("mixed, and ends an escape", String.raw`\u00Ab\"c\u005Cd/e+ä😀9~`),
  body("the base64 form", ITS_BASE64_FORM.replace("=", String.raw`\u003D`)),
  body("the Access token", String.raw`Access\u002DToken-\u0031`),
  { ...body("the error text of the API", String.raw`Access-Token\u002d1`), status: 403 },
  { ...body("the error text of the token endpoint", String.raw`Ab\"c\\d\/e+\u00e4\ud83d\ude009~`), from: "token endpoint", status: 400 },
];

const ESCAPED_AND_CUT = [
  String.raw`\u0065+ä😀9~`,
  String.raw`\/e+\u00E4\ud83d\ude009~`,
  String.raw`b\"c\\d/e+ä😀9~`,
  String.raw`0041b"c\d/e+ä😀9~`,
  String.raw`u002f\u0065+ä😀9~`,
  String.raw`002Bä😀9~`,
  String.raw`B\u00e4😀9~`,
  String.raw`3D\uDE009~`,
].map(cutBody);

const NOT_LEAKED = [
  cutBody(String.raw`\u007eä😀9`),
  cutBody(String.raw`\ude009\u007e`),
  cutBody(String.raw`0039~`),
  body("another character", String.raw`Ab\"c\\d\/e\u002cä😀9~`),
  body("another letter case", String.raw`Ab\"c\\D\/e+ä😀9~`),
  body("no escape of JSON", String.raw`\U0041b"c\d/e+ä😀9~`),
  body("a part of an escape", String.raw`\u041b"c\d/e+ä😀9~`),
  { ...body("a body that is not cut", String.raw`002b\u00e4😀9~`), body: String.raw`002b\u00e4😀9~` },
];

Given(
  /^any result contains a form of a Credential or Access token used in that call, with any of its characters written as a JSON escape \(.*\)$/,
  async (world: World) => {
    const file = "/var/tmp/sst-json-escapes.json";
    const [inPrint, inFile] = [String.raw`Pw\u002dTest-12\u0033`, String.raw`P\u0077-Test\u002D123`];
    const sshd = await dockerSshd(world);
    world.context.onTestFinished(() => {
      sshd.exec(`rm -f ${file}`);
    });
    sshd.exec(`printf %s '{"password":"${inFile}"}' > ${file}`);
    const fromSudo = await trySudo(world, [
      prints("sudo output", inPrint, `printf %s '${around(inPrint)}'`),
      prints("sudo error text", inPrint, `printf %s '${around(inPrint)}' >&2; exit 1`),
      ...[String.raw`\u0074-123`, "002D123", String.raw`D\u00312\u0033`].map((suffix) => prints(`sudo output that starts with ${suffix}`, suffix, sudoCutBefore(suffix))),
      { name: "a file", leaked: inFile, tool: "ssh_get_sudo", args: { remote_path: file, local_path: "downloaded" } },
    ]);
    const fromApi = await tryApi(SECRET_WITH_ESCAPES, [...ESCAPED, ...ESCAPED_AND_CUT, ...NOT_LEAKED]);
    const likeAnEscape = await tryApi(SECRET_LIKE_AN_ESCAPE, [
      body("plain text like an escape", SECRET_LIKE_AN_ESCAPE),
      body("as JSON.stringify writes it, like an escape", String.raw`\\u0041\\\"b\\\\c/\\9`),
      body("mixed, like an escape", String.raw`\u005cu0041\\"b\\u005Cc\/\9`),
      cutBody(String.raw`\\\c/\\9`),
    ]);
    const leaks = ESCAPED.length + ESCAPED_AND_CUT.length;
    world.tried = [...fromSudo, ...fromApi.slice(0, leaks), ...likeAnEscape];
    world.notLeaked = fromApi.slice(leaks);
  },
);

Then(/^it is withheld as in `id-withheld-result`, also when the output was truncated \(see `id-withheld-truncated-suffix`\)$/, (world: World) => {
  expect(world.tried).toHaveLength(6 + 16 + 8 + 4);
  for (const tried of world.tried) {
    expectWithheld(tried);
    expect(textOf(tried.result), tried.name).not.toContain(tried.leaked);
  }
  expect(world.notLeaked).toHaveLength(NOT_LEAKED.length);
  for (const { name, leaked, result } of world.notLeaked) {
    expect(result.isError ?? false, `${name}: ${textOf(result)}`).toBe(false);
    expect(textOf(result), name).toContain(leaked);
  }
});
