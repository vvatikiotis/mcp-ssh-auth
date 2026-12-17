import { describe, expect, test } from "vitest";
import { homeFolderProblem } from "../src/home-folder.ts";

describe("the home folders the MCP server does not start in", () => {
  test("the account's home folder holding a backslash, while $HOME is fine, stops the MCP server", () => {
    expect(homeFolderProblem("/home/jose", "/home/jo\\se")).toBe(
      "ssh-secrets-mcp cannot run with the home folder /home/jo\\se: its path holds '\\', a backslash, which ssh may expand differently from platform to platform. " +
        'Use an account whose home folder path holds none of *, ?, [, a backslash or a character outside ASCII, and leave HOME set to it (Operator-Guide.md, "Home folder").',
    );
  });

  test("a $HOME that is not the account's home folder stops the MCP server, naming both", () => {
    expect(homeFolderProblem("/tmp/other", "/Users/example-user")).toBe(
      "ssh-secrets-mcp cannot run with HOME=/tmp/other: the home folder of the Operator's account is /Users/example-user. " +
        "ssh, pass and the MCP server would read some files under one and some under the other. " +
        'Leave HOME set to /Users/example-user (Operator-Guide.md, "Home folder").',
    );
  });

  test("a relative $HOME stops the MCP server, naming both", () => {
    expect(homeFolderProblem("Users/example-user", "/Users/example-user")).toBe(
      "ssh-secrets-mcp cannot run with HOME=Users/example-user: the home folder of the Operator's account is /Users/example-user. " +
        "ssh, pass and the MCP server would read some files under one and some under the other. " +
        'Leave HOME set to /Users/example-user (Operator-Guide.md, "Home folder").',
    );
  });

  test.each([
    ["with a trailing slash", "/Users/example-user/"],
    ["through . and ..", "/Users/./other/../example-user"],
    ["unset", undefined],
  ])("a $HOME %s that names the account's home folder starts the MCP server", (_, home) => {
    expect(homeFolderProblem(home, "/Users/example-user")).toBeUndefined();
  });
});
