import { describe, expect, test } from "vitest";
import { homeFolderProblem } from "../src/home-folder.ts";

describe("the home folders the MCP server does not start in", () => {
  test("the account's home folder holding a backslash, while $HOME is fine, stops the MCP server", () => {
    expect(homeFolderProblem("/home/jose", "/home/jo\\se")).toBe(
      "ssh-secrets-mcp cannot run with the home folder /home/jo\\se: its path holds '\\', a backslash, which ssh may expand differently from platform to platform. " +
        'Use an account whose home folder path holds none of *, ?, [, a backslash or a character outside ASCII, and leave HOME set to it (Operator-Guide.md, "Home folder").',
    );
  });
});
