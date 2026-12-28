import { describe, expect, test } from "vitest";
import { outputForAgent } from "../src/output.ts";

describe("output for the agent", () => {
  test("output the MCP server already cut to 1 MB says so even when it fits the agent's limits", () => {
    expect(outputForAgent("tail\n", true)).toBe(
      "[Output truncated: showing the last 1 lines (5 bytes); the MCP server kept only the last 1 MB of the output]\ntail\n",
    );
  });
});
