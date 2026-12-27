import { describe, expect, test } from "vitest";
import { homeFolderProblem } from "../src/home-folder.ts";

describe("the home folders the MCP server does not start in", () => {
  test("a $HOME through . and .. that names the account's home folder starts the MCP server", () => {
    expect(homeFolderProblem("/Users/./other/../example-user", "/Users/example-user")).toBeUndefined();
  });
});
