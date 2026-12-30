/**
 * Step definitions of the scenarios of `features/api.feature` on the check of `path`, and on how the MCP server normalises it.
 *
 * Every path is tried with both tools. A path that is sent is compared with the request line that the test API got, not with
 * a decoded one, and the `Host` header shows that the request went to the host of `base_url`.
 *
 * No `path` is known that changes the scheme, host or port of the built URL, so for that check a replaced `URL.parse` gives
 * another URL, or `null`, which stands for a URL that it cannot read.
 */
import { Given, Then } from "quickpickle";
import { expect, vi } from "vitest";
import { expectRefused, makeRefusedCalls, NOT_A_PATH, type Refusal, send } from "./api-agent.ts";
import { type ApiWorld, CLIENT_CREDENTIALS, GOOD_PROFILE, onExampleHost2, startApi } from "./api-calls.ts";
import { API_TOOLS, apiArguments, EXAMPLE_PROFILE } from "./config.ts";
import type { DocString } from "./example-hosts.ts";
import { testApi } from "./servers.ts";

/** Paths, and for each one the path that the MCP server makes of it. */
export type NormalisedPaths = Readonly<Record<string, string>>;

interface PathWorld extends ApiWorld {
  climbing: ReadonlyArray<string>;
  /** The `base_url` of each profile that has a path in it. */
  baseUrls: Readonly<Record<string, string>>;
}

/** Each tool's call of `path` on `profile`, which must fail with `text`. */
export const withBothTools = (profile: string, path: string, text: string): ReadonlyArray<Refusal> =>
  API_TOOLS.map((tool) => ({ tool, args: { ...apiArguments(tool, profile), path }, text }));

/** Each tool on `profile` sends each path as the MCP server normalised it, to the host of `base_url`. */
export const expectSentAs = async (world: ApiWorld, profile: string, paths: NormalisedPaths) => {
  const host = `localhost:${world.server.api.port}`;
  const methods = { api_get: "GET", api_write: "POST" };
  expect(Object.keys(paths).length).toBeGreaterThan(0);
  for (const [path, sent] of Object.entries(paths)) {
    for (const tool of API_TOOLS) {
      const { method, url, headers } = await send(world, tool, { ...apiArguments(tool, profile), path });
      expect({ method, url, host: headers["host"] }, `${tool} ${path}`).toEqual({ method: methods[tool], url: sent, host });
    }
  }
};

/** Both tools on `profile` refuse each path, because `entry` of its `deny_paths` blocks the path that the MCP server makes of it. */
export const expectBlocked = async (world: ApiWorld, profile: string, entry: string, paths: NormalisedPaths) => {
  const refusals = Object.entries(paths).flatMap(([path, normalised]) =>
    withBothTools(profile, path, `path '${normalised}' is blocked by deny_paths entry '${entry}'. Nothing was sent.`),
  );
  await expectRefused(world, refusals);
};

const TO_ANOTHER_HOST = ["@evil.example/", ".evil.example/", ":80/", "http://evil.example/", "\\evil.example/"];
const NOT_FROM_THE_ROOT = ["", "users", "?a=/b", "#/a", "../a", "%2Fa", " /a", "\n/a"];
const CONTROL_CHARACTERS = [...Array.from({ length: 0x20 }, (_, i) => i), ...Array.from({ length: 0xa0 - 0x7f }, (_, i) => 0x7f + i)];

Given(/^`path` does not start with `\/`, or contains a control character \(including a newline\) or a space$/, async (world: ApiWorld) => {
  const { port } = await testApi();
  await startApi(world, onExampleHost2("with-token", `http://localhost:${port}`, { auth: CLIENT_CREDENTIALS }), {});
  const characters = [" ", ...CONTROL_CHARACTERS.map((code) => String.fromCharCode(code))];
  const unusable = [
    "/users\noutput = /home/example-user/.ssh/authorized_keys",
    "/\t/evil.example/",
    "/a HTTP/1.1\r\nHost: evil.example\r\n\r\n",
    ...characters.flatMap((character) => [`/${character}a`, `/a${character}`, `/a?b=c${character}d`]),
  ];
  const refusals = [
    ...[...TO_ANOTHER_HOST, ...NOT_FROM_THE_ROOT].map((path) => ({ path, text: "path must start with '/'. Nothing was sent." })),
    ...unusable.map((path) => ({ path, text: NOT_A_PATH })),
  ];
  await makeRefusedCalls(
    world,
    [GOOD_PROFILE, "with-token"].flatMap((profile) => refusals.flatMap(({ path, text }) => withBothTools(profile, path, text))),
  );
  expect(world.unsent).toHaveLength(4 * (13 + 3 + 3 * 66));
});

Given("the URL is built", (world: ApiWorld) => startApi(world, "", {}));

const OTHER_URLS: ReadonlyArray<(url: URL) => URL | null> = [
  () => null,
  (url) => new URL(url.href.replace("http:", "https:")),
  (url) => new URL(url.href.replace("localhost", "evil.example")),
  (url) => new URL(url.href.replace(/:\d+/, ":1")),
  (url) => new URL(url.href.replace(/:\d+/, "")),
];

Given("its scheme, host or port does not equal those of `base_url`", async (world: ApiWorld) => {
  const text = "path would send the request to another scheme, host or port than base_url. Nothing was sent.";
  const unsent = [];
  for (const other of OTHER_URLS) {
    const parse = vi.spyOn(URL, "parse").mockImplementation((url, base) => other(new URL(url, base)));
    try {
      await makeRefusedCalls(world, withBothTools(GOOD_PROFILE, "/a", text));
    } finally {
      parse.mockRestore();
    }
    unsent.push(...world.unsent);
  }
  world.unsent = unsent;
});

const DENIES_SECRETS = "denies-secrets";
const SECRETS = "/secrets/**";

Then("the MCP server normalises `path` before matching `deny_paths`, and sends the normalised path", async (world: ApiWorld) => {
  const { port } = await testApi();
  await startApi(world, onExampleHost2(DENIES_SECRETS, `http://localhost:${port}`, { deny_paths: JSON.stringify([SECRETS]) }), {});
  await expectBlocked(world, DENIES_SECRETS, SECRETS, {
    "/public/../secrets/x": "/secrets/x",
    "/public/%2e%2e/secrets/x": "/secrets/x",
    "//secrets//x": "/secrets/x",
    "/public\\..\\secrets\\x": "/secrets/x",
    "/\\secrets/x": "/secrets/x",
  });
  await expectSentAs(world, DENIES_SECRETS, {
    "/public/%2e%2e/users//x?y=1": "/users/x?y=1",
    "/secrets/../public\\x": "/public/x",
    "/users?limit=1&q=a%20b": "/users?limit=1&q=a%20b",
  });
});

Then(/^it turns each `\\` into `\/`, merges repeated `\/`, and resolves `\.\.` and percent-encoded dots$/, async (world: ApiWorld) => {
  await expectSentAs(world, GOOD_PROFILE, {
    "/a\\b\\c": "/a/b/c",
    "/a//b///c": "/a/b/c",
    "/a\\\\b\\/c//": "/a/b/c/",
    "//evil.example/x": "/evil.example/x",
    "/\\evil.example/x": "/evil.example/x",
    "/a/../b": "/b",
    "/a/b/..": "/a/",
    "/a/./b/.": "/a/b/",
    "/a/%2e%2E/b": "/b",
    "/a/.%2E/b": "/b",
    "/a/%2e./b": "/b",
    "/a/%2E/b": "/a/b",
    "/a..b/.c/c./...": "/a..b/.c/c./...",
    "/a/../b?next=/../c&x=%2e%2e&y=//z&w=\\..": "/b?next=/../c&x=%2e%2e&y=//z&w=\\..",
    "/a//../b": "/b",
    "/a/b\\\\%2e%2e/c": "/a/c",
  });
});

Given("`..` would climb above the agent's `path`", (world: PathWorld) => {
  world.climbing = [
    "/../users",
    "/%2e%2e/users",
    "//../users",
    "/..",
    "/a/../..",
    "/a/../../a/b",
    "/a//..//../b",
    "/.%2E/a",
    "/%2E./a",
    "/./../a",
    "/\\..\\a",
    "/a\\..\\..\\b",
    "/../../../etc/passwd",
    "/..?a=b",
    "/..#a",
  ];
});

const WITHOUT_CLIMB: NormalisedPaths = { "/a/../users": "/users", "/a/b/../..": "/", "/a?b=/../..": "/a?b=/../..", "/..a/...": "/..a/..." };

Then("the call fails without sending anything, naming the path", async (world: PathWorld) => {
  const { port } = await testApi();
  await startApi(world, onExampleHost2("only-a-slash", `http://localhost:${port}/`, {}), {});
  for (const profile of [GOOD_PROFILE, "only-a-slash"]) {
    await expectRefused(
      world,
      world.climbing.flatMap((path) => withBothTools(profile, path, `path '${path}' climbs above '/' with '..'. Remove the '..' that climbs. Nothing was sent.`)),
    );
    await expectSentAs(world, profile, WITHOUT_CLIMB);
  }
});

Given("`base_url` has a path", async (world: PathWorld) => {
  const { port } = await testApi();
  world.baseUrls = {
    [EXAMPLE_PROFILE]: "http://localhost:8080/api",
    "in-capitals": "http://LOCALHOST:80/api/",
    longer: `http://localhost:${port}/api/v2`,
  };
  await startApi(world, Object.entries(world.baseUrls).map(([name, url]) => onExampleHost2(name, url, {})).join(""), {});
});

Then("the error also names `base_url`, as written in the config file, and says nothing above it can be reached", async (world: PathWorld) => {
  const textFor = (path: string, url: string) =>
    `path '${path}' climbs above '/' with '..'. The path is relative to the profile's base_url, ${url}, and nothing above it can be reached. Remove the '..' that climbs. Nothing was sent.`;
  await expectRefused(
    world,
    Object.entries(world.baseUrls).flatMap(([profile, url]) => world.climbing.flatMap((path) => withBothTools(profile, path, textFor(path, url)))),
  );
  await expectSentAs(world, "longer", Object.fromEntries(Object.entries(WITHOUT_CLIMB).map(([path, sent]) => [path, `/api/v2${sent}`])));
});

Then(/^with `base_url: ([^`]+)`, for `"([^"]+)"`, the error is:$/, async (world: PathWorld, url: string, path: string, error: DocString) => {
  expect(world.baseUrls[EXAMPLE_PROFILE]).toBe(url);
  await expectRefused(world, withBothTools(EXAMPLE_PROFILE, path, error.toString()));
});

Given(/^`path` or its query string contains an encoded `\/` \(`%2F`\) or `\\` \(`%5C`\), in any letter case$/, async (world: ApiWorld) => {
  await startApi(world, "", {});
  const encoded = ["%2F", "%2f", "%5C", "%5c"];
  const paths = encoded.flatMap((one) => [`/a${one}b`, `/${one}evil.example/`, `/a/..${one}b`, `/a${one}`, `/a?next=${one}home`, `/a?${one}`, `/a?b=%252F${one}`]);
  const text = "path must not contain an encoded '/' (%2F) or '\\' (%5C); web servers disagree on what these mean. Nothing was sent.";
  await makeRefusedCalls(world, paths.flatMap((path) => withBothTools(GOOD_PROFILE, path, text)));
  expect(world.unsent).toHaveLength(56);
});
