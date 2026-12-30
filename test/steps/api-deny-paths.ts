/**
 * Step definitions of the scenarios of `features/api.feature` on the `deny_paths` of an API profile. Every path is tried with
 * both tools: a blocked one gives the whole error, which names the entry, and the test API gets each path next to it.
 */
import { Given, Then } from "quickpickle";
import { type ApiWorld, onExampleHost2, startApi } from "./api-calls.ts";
import { expectBlocked, expectSentAs } from "./api-path-checks.ts";
import { testApi } from "./servers.ts";

const REALMS = "/admin/realms/*/clients/*/client-secret";

const DENY_PATHS = {
  example: [REALMS],
  literal: ["/a.b", "/a(b)+[c]", "/a+", "/a{1,2}", "/[ab]", "/x|y", "/^c$", "/d?", "/\\d"],
  whole: ["/secrets/**", "/admin", "/files/*", "/café", "/odd/%41"],
  star: ["/users/*/keys", "/files/*.pdf"],
  "double-star": ["/admin/secrets/**", "/a/**/z", "/**/keys"],
  everything: ["/**"],
  slashes: ["/admin/", "/users", "/files/*/", "/secrets/**/"],
  "letter-case": ["/ADMIN/users", "/ädmin", "/Secrets/**"],
};

const startDenying = async (world: ApiWorld) => {
  const { port } = await testApi();
  const profiles = Object.entries(DENY_PATHS).map(([name, entries]) => onExampleHost2(name, `http://localhost:${port}`, { deny_paths: JSON.stringify(entries) }));
  await startApi(world, profiles.join(""), {});
};

Given("a `deny_paths` entry", startDenying);
Given("a `deny_paths` entry with `*`", startDenying);
Given("a `deny_paths` entry with `**`", startDenying);

Given("a profile whose `base_url` has a path", async (world: ApiWorld) => {
  const { port } = await testApi();
  const profiles =
    onExampleHost2("on-api", `http://localhost:${port}/api`, { deny_paths: '["/admin/**", "/api/private/**"]' }) +
    onExampleHost2("on-admin", `http://localhost:${port}/admin/`, { deny_paths: '["/admin/**"]' });
  await startApi(world, profiles, {});
});

Then("`deny_paths` match the agent's `path`, not a path that `base_url` puts in front of it", async (world: ApiWorld) => {
  await expectBlocked(world, "on-api", "/admin/**", { "/admin/users": "/admin/users", "/x/../admin/users": "/admin/users" });
  await expectBlocked(world, "on-api", "/api/private/**", { "/api/private/x": "/api/private/x" });
  await expectSentAs(world, "on-api", { "/users": "/api/users", "/private/x": "/api/private/x", "/api/admin/x": "/api/api/admin/x" });
  await expectBlocked(world, "on-admin", "/admin/**", { "/admin/x": "/admin/x" });
  await expectSentAs(world, "on-admin", { "/x": "/admin/x", "/": "/admin/" });
});

Then("it is a glob, not a regular expression: only `*` and `**` are special", async (world: ApiWorld) => {
  await expectBlocked(world, "literal", "/a.b", { "/a.b": "/a.b" });
  await expectBlocked(world, "literal", "/a(b)+[c]", { "/a(b)+[c]": "/a(b)+[c]" });
  await expectBlocked(world, "literal", "/a+", { "/a+": "/a+" });
  await expectBlocked(world, "literal", "/a{1,2}", { "/a%7B1,2%7D": "/a%7B1,2%7D" });
  await expectBlocked(world, "literal", "/[ab]", { "/[ab]": "/[ab]" });
  await expectBlocked(world, "literal", "/x|y", { "/x|y": "/x|y" });
  await expectBlocked(world, "literal", "/^c$", { "/%5Ec$": "/%5Ec$" });
  await expectBlocked(world, "literal", "/d?", { "/d%3F": "/d%3F" });
  const matchesOfTheRegExp = ["/aXb", "/abbc", "/aaa", "/aa", "/a", "/b", "/x", "/y", "/c", "/d", "/5"];
  await expectSentAs(world, "literal", Object.fromEntries(matchesOfTheRegExp.map((path) => [path, path])));
});

Then("the pattern matches the whole normalised, percent-decoded path, without the query string", async (world: ApiWorld) => {
  await expectBlocked(world, "example", REALMS, {
    "/Admin/realms/master/clients/abc/client-secret/?x=1": "/Admin/realms/master/clients/abc/client-secret/",
  });
  await expectSentAs(world, "example", {
    "/admin/realms/master/clients/abc": "/admin/realms/master/clients/abc",
    "/v1/admin/realms/master/clients/abc/client-secret": "/v1/admin/realms/master/clients/abc/client-secret",
    "/admin/realms/master/clients/abc/client-secret/x": "/admin/realms/master/clients/abc/client-secret/x",
  });
  await expectBlocked(world, "whole", "/secrets/**", {
    "/public/../secrets/x": "/secrets/x",
    "/public/%2e%2e/secrets/x": "/secrets/x",
    "/public/.%2E/secrets/x": "/secrets/x",
    "/public/%2E./%2e/secrets/x": "/secrets/x",
    "//secrets//x": "/secrets/x",
    "/\\secrets\\x": "/secrets/x",
    "/secrets/x/..": "/secrets/",
    "/%73ecret%53": "/%73ecret%53",
    "/secrets?a=/../public": "/secrets",
    "/secrets#/../public": "/secrets",
  });
  await expectBlocked(world, "whole", "/files/*", { "/files/%zz": "/files/%zz", "/files/%ff": "/files/%ff" });
  await expectBlocked(world, "whole", "/café", { "/caf%C3%A9": "/caf%C3%A9", "/café": "/caf%C3%A9" });
  await expectBlocked(world, "whole", "/odd/%41", { "/odd/%2541": "/odd/%2541" });
  await expectBlocked(world, "whole", "/admin", { "/admin?x=1": "/admin" });
  await expectSentAs(world, "whole", {
    "/admin/x": "/admin/x",
    "/v1/admin": "/v1/admin",
    "/administrator": "/administrator",
    "/odd/%41": "/odd/%41",
    "/search?path=/secrets/x": "/search?path=/secrets/x",
    "/search?/../secrets/x": "/search?/../secrets/x",
    "/secrets/%2e%2e/public//x\\y?a=1": "/public/x/y?a=1",
  });
});

Then(/^`\*` matches within one path segment \(never a `\/`\)$/, async (world: ApiWorld) => {
  await expectBlocked(world, "star", "/users/*/keys", { "/users/42/keys": "/users/42/keys", "/users/a%0Ab%3F/keys": "/users/a%0Ab%3F/keys", "/users//42//keys": "/users/42/keys" });
  await expectBlocked(world, "star", "/files/*.pdf", { "/files/report.pdf": "/files/report.pdf", "/files/a.pdf.pdf": "/files/a.pdf.pdf", "/files/.pdf": "/files/.pdf" });
  const others = ["/users/42/x/keys", "/users/42/keys/x", "/users/keys", "/files/a/report.pdf", "/files/report.pdfx"];
  await expectSentAs(world, "star", Object.fromEntries(others.map((path) => [path, path])));
});

Then(/^`\*\*` matches any number of segments, including none, so `\/admin\/secrets\/\*\*` also blocks `\/admin\/secrets`$/, async (world: ApiWorld) => {
  await expectBlocked(world, "double-star", "/admin/secrets/**", {
    "/admin/secrets": "/admin/secrets",
    "/admin/secrets/": "/admin/secrets/",
    "/admin/secrets/a": "/admin/secrets/a",
    "/admin/secrets/a/b/c": "/admin/secrets/a/b/c",
  });
  await expectBlocked(world, "double-star", "/a/**/z", { "/a/z": "/a/z", "/a/b/z": "/a/b/z", "/a/b/c/z": "/a/b/c/z" });
  await expectBlocked(world, "double-star", "/**/keys", { "/keys": "/keys", "/users/42/keys": "/users/42/keys" });
  await expectBlocked(world, "everything", "/**", { "/": "/", "/anything/at/all": "/anything/at/all" });
  const others = ["/admin/secretsX", "/admin", "/a/b/z/c", "/a/bz", "/b/z", "/keys/42", "/"];
  await expectSentAs(world, "double-star", Object.fromEntries(others.map((path) => [path, path])));
});

Then(/^a trailing `\/` is ignored, on the pattern and on the path$/, async (world: ApiWorld) => {
  await expectBlocked(world, "slashes", "/admin/", { "/admin": "/admin", "/admin/": "/admin/", "/admin//": "/admin/", "/admin/?x=1": "/admin/" });
  await expectBlocked(world, "slashes", "/users", { "/users": "/users", "/users/": "/users/", "/users\\": "/users/" });
  await expectBlocked(world, "slashes", "/files/*/", { "/files/a": "/files/a", "/files/a/": "/files/a/" });
  await expectBlocked(world, "slashes", "/secrets/**/", { "/secrets": "/secrets", "/secrets/a/b": "/secrets/a/b", "/secrets/a/": "/secrets/a/" });
  await expectSentAs(world, "slashes", { "/admin/x": "/admin/x", "/users/x/": "/users/x/", "/files/": "/files/" });
});

Then("letter case is ignored", async (world: ApiWorld) => {
  await expectBlocked(world, "letter-case", "/ADMIN/users", { "/admin/Users": "/admin/Users", "/ADMIN/USERS": "/ADMIN/USERS", "/%41dmin/%75sers": "/%41dmin/%75sers" });
  await expectBlocked(world, "letter-case", "/ädmin", { "/ÄDMIN": "/%C3%84DMIN", "/%c3%84dmin": "/%c3%84dmin", "/ädmin": "/%C3%A4dmin" });
  await expectBlocked(world, "letter-case", "/Secrets/**", { "/secrets/x": "/secrets/x", "/SECRETS": "/SECRETS" });
  await expectSentAs(world, "letter-case", { "/Admin/User": "/Admin/User", "/Public": "/Public" });
});
