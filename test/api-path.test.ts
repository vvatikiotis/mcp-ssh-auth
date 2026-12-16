/** Path checks for the `api_*` tools: what `path` may hold, how it is normalised, and how `deny_paths` globs match. */
import { describe, expect, test } from "vitest";
import { checkPath } from "../src/api-path.ts";

/** A profile whose base_url, as the Operator wrote it, is `baseUrl`. */
const profileAt = (baseUrl: string, denyPaths: ReadonlyArray<string> = []) => ({
  baseUrl: new URL(baseUrl),
  baseUrlAsWritten: baseUrl,
  denyPaths,
});
const BASE = "http://localhost:8080";

const refusedBy = (path: string, denyPaths: ReadonlyArray<string> = [], baseUrl = BASE) => {
  const result = checkPath(profileAt(baseUrl, denyPaths), path);
  if (result.ok) throw new Error(`'${path}' was allowed as '${result.path}'`);
  return result.reason;
};
const allowed = (path: string, denyPaths: ReadonlyArray<string> = []) => {
  const result = checkPath(profileAt(BASE, denyPaths), path);
  if (!result.ok) throw new Error(`'${path}' was refused: ${result.reason}`);
  return result.path;
};

describe("what path may hold", () => {
  test("a path that does not start with / is refused (spec example)", () => {
    expect(refusedBy("@evil.example/")).toBe("path must start with '/'.");
    expect(refusedBy("users")).toBe("path must start with '/'.");
    expect(refusedBy("")).toBe("path must start with '/'.");
  });

  test("a control character (including a newline) or a space, anywhere in path or its query, is refused", () => {
    const reason = "path must not contain a control character or a space.";
    expect(refusedBy("/users\noutput = /home/example-user/.ssh/authorized_keys")).toBe(reason); // spec example
    for (const path of ["/a b", "/a?q=x y", "/a\tb", "/a\rb", "/a\u0000", "/a\u007f", "/a\u0085"]) {
      expect(refusedBy(path), JSON.stringify(path)).toBe(reason);
    }
  });

  test("an encoded / (%2F) or \\ (%5C), in any letter case and also in the query, is refused", () => {
    const reason = "path must not contain an encoded '/' (%2F) or '\\' (%5C); web servers disagree on what these mean.";
    for (const path of ["/a%2Fb", "/a%2fb", "/a%5Cb", "/a%5cb", "/a?next=%2Fhome"]) {
      expect(refusedBy(path), path).toBe(reason);
    }
  });

  test("a `..` that would climb above /, in every spelling the URL parser reads as `..` and after merging repeated /, is refused, quoting the path as sent", () => {
    for (const path of ["/../../a", "/a/../..", "/%2e%2e/a", "/.%2E/a", "/%2E./a", "/a\\..\\..\\b", "//../a"]) {
      expect(refusedBy(path), path).toBe(`path '${path}' climbs above '/' with '..'. Remove the '..' that climbs.`);
    }
  });

  test("with a path in base_url, a `..` that climbs is refused, naming base_url as the Operator wrote it", () => {
    expect(refusedBy("/../../users", [], "http://localhost:8080/api")).toBe(
      "path '/../../users' climbs above '/' with '..'. The path is relative to the profile's base_url, " +
        "http://localhost:8080/api, and nothing above it can be reached. Remove the '..' that climbs.",
    );
    expect(refusedBy("/..", [], "http://LOCALHOST:80/api/")).toMatch(/base_url, http:\/\/LOCALHOST:80\/api\/, and/);
  });

  test("a `..` in the query string does not count as climbing", () => {
    expect(allowed("/a?x=/../..")).toBe("/a?x=/../..");
  });
});

describe("normalising path", () => {
  test("`..` and `.` segments, plain or percent-encoded in any letter case, are resolved; the query is kept as is", () => {
    expect(allowed("/public/../secrets/x")).toBe("/secrets/x");
    expect(allowed("/public/%2e%2e/secrets/x")).toBe("/secrets/x");
    expect(allowed("/public/.%2E/secrets/x")).toBe("/secrets/x");
    expect(allowed("/public/%2E./secrets/x")).toBe("/secrets/x");
    expect(allowed("/a/./b/%2e/c")).toBe("/a/b/c");
    expect(allowed("/a/b/..")).toBe("/a/");
    expect(allowed("/a/../b?next=../c&x=%2e%2e")).toBe("/b?next=../c&x=%2e%2e");
  });

  test("repeated / are merged, as many web servers do, so `//` cannot slip past deny_paths", () => {
    expect(allowed("/a//b///c?x=//y")).toBe("/a/b/c?x=//y");
    expect(allowed("//evil.example/x")).toBe("/evil.example/x");
    expect(allowed("/\\evil.example/x")).toBe("/evil.example/x");
    expect(refusedBy("/admin//secrets/x", ["/admin/secrets/**"])).toBe(
      "path '/admin/secrets/x' is blocked by deny_paths entry '/admin/secrets/**'.",
    );
  });

  test("a raw \\ in the path is read as /, as the URL parser does for http and https", () => {
    expect(allowed("/a\\b\\..\\c")).toBe("/a/c");
  });

  test("a path that needs no normalising is sent as written", () => {
    expect(allowed("/users?limit=1&q=a%20b")).toBe("/users?limit=1&q=a%20b");
    expect(allowed("/")).toBe("/");
    expect(allowed("/a..b/.c/c.")).toBe("/a..b/.c/c.");
  });
});

describe("deny_paths", () => {
  test("spec example: `..` and encoded dots are resolved before matching", () => {
    const deny = ["/secrets/**"];
    expect(refusedBy("/public/../secrets/x", deny)).toBe("path '/secrets/x' is blocked by deny_paths entry '/secrets/**'.");
    expect(refusedBy("/public/%2e%2e/secrets/x", deny)).toBe(
      "path '/secrets/x' is blocked by deny_paths entry '/secrets/**'.",
    );
  });

  test("spec example: `*` within a segment, letter case, a trailing / and the query string", () => {
    const deny = ["/admin/realms/*/clients/*/client-secret"];
    expect(refusedBy("/Admin/realms/master/clients/abc/client-secret/?x=1", deny)).toBe(
      "path '/Admin/realms/master/clients/abc/client-secret/' is blocked by deny_paths entry '/admin/realms/*/clients/*/client-secret'.",
    );
    expect(allowed("/admin/realms/master/clients/abc", deny)).toBe("/admin/realms/master/clients/abc");
  });

  test("`*` matches within one segment only, never a /", () => {
    const deny = ["/users/*/keys"];
    expect(refusedBy("/users/42/keys", deny)).toMatch(/is blocked/);
    expect(allowed("/users/42/x/keys", deny)).toBe("/users/42/x/keys");
    expect(allowed("/users/42/keys/x", deny)).toBe("/users/42/keys/x");
    expect(refusedBy("/files/report.pdf", ["/files/*.pdf"])).toMatch(/is blocked/);
    expect(allowed("/files/a/report.pdf", ["/files/*.pdf"])).toBe("/files/a/report.pdf");
  });

  test("`**` matches any number of segments, including none, also in the middle of a pattern", () => {
    expect(refusedBy("/admin/secrets", ["/admin/secrets/**"])).toMatch(/is blocked/); // spec example
    expect(refusedBy("/admin/secrets/", ["/admin/secrets/**"])).toMatch(/is blocked/);
    expect(refusedBy("/admin/secrets/a/b/c", ["/admin/secrets/**"])).toMatch(/is blocked/);
    expect(allowed("/admin/secretsX", ["/admin/secrets/**"])).toBe("/admin/secretsX");
    for (const path of ["/a/z", "/a/b/z", "/a/b/c/z"]) expect(refusedBy(path, ["/a/**/z"])).toMatch(/is blocked/);
    expect(allowed("/a/b/z/c", ["/a/**/z"])).toBe("/a/b/z/c");
    expect(refusedBy("/", ["/**"])).toMatch(/is blocked/);
    expect(refusedBy("/anything/at/all", ["/**"])).toMatch(/is blocked/);
  });

  test("a pattern matches the whole path: no prefix or suffix match", () => {
    expect(allowed("/v1/admin", ["/admin"])).toBe("/v1/admin");
    expect(allowed("/admin/x", ["/admin"])).toBe("/admin/x");
  });

  test("a trailing / is ignored, on the pattern and on the path", () => {
    expect(refusedBy("/admin", ["/admin/"])).toMatch(/is blocked/);
    expect(refusedBy("/admin/", ["/admin"])).toMatch(/is blocked/);
  });

  test("letter case is ignored, on the pattern and on the path", () => {
    expect(refusedBy("/admin/Users", ["/ADMIN/users"])).toMatch(/is blocked/);
    expect(refusedBy("/ÄDMIN", ["/ädmin"])).toMatch(/is blocked/);
  });

  test("the path is percent-decoded before matching; the query string is not matched", () => {
    expect(refusedBy("/%61dmin/%53ecrets", ["/admin/secrets"])).toBe(
      "path '/%61dmin/%53ecrets' is blocked by deny_paths entry '/admin/secrets'.",
    );
    expect(refusedBy("/caf%C3%A9", ["/café"])).toMatch(/is blocked/);
    expect(refusedBy("/café", ["/café"])).toMatch(/is blocked/);
    expect(allowed("/search?path=/admin", ["/admin/**"])).toBe("/search?path=/admin");
    expect(refusedBy("/admin?x=1", ["/admin"])).toMatch(/is blocked/);
  });

  test("characters other than * are literal in a pattern, not regular-expression syntax", () => {
    expect(allowed("/aXb", ["/a.b"])).toBe("/aXb");
    expect(refusedBy("/a.b", ["/a.b"])).toMatch(/is blocked/);
    expect(refusedBy("/a(b)+[c]", ["/a(b)+[c]"])).toMatch(/is blocked/);
    expect(allowed("/aaa", ["/a+"])).toBe("/aaa");
  });

  test("a malformed or non-UTF-8 percent-escape does not stop matching", () => {
    expect(refusedBy("/admin/%zz", ["/admin/*"])).toMatch(/is blocked/);
    expect(refusedBy("/admin/%ff", ["/admin/*"])).toMatch(/is blocked/);
  });
});
