import { describe, expect, test } from "vitest";
import { outputForAgent } from "../src/output.ts";

describe("output for the agent", () => {
  test("output within both limits is returned as is", () => {
    const out = `${"x".repeat(99)}\n`.repeat(500);
    expect(outputForAgent(out, false)).toBe(out);
  });

  test("exactly 2000 lines and exactly 50 KB are not truncated", () => {
    expect(outputForAgent("a\n".repeat(2000), false)).toBe("a\n".repeat(2000));
    const kb50 = "y".repeat(51199) + "\n";
    expect(outputForAgent(kb50, false)).toBe(kb50);
  });

  test("a byte cut never splits a multi-byte character", () => {
    const out = "é".repeat(30000); // 60000 bytes, one line
    const result = outputForAgent(out, false);
    const shown = result.slice(result.indexOf("]\n") + 2);
    expect(shown).toBe("é".repeat(25600));
    expect(result.startsWith("[Output truncated: showing the last 1 lines (51200 bytes) of 1 lines (60000 bytes)]\n")).toBe(true);
  });

  test("output the MCP server already cut to 1 MB says so even when it fits the agent's limits", () => {
    expect(outputForAgent("tail\n", true)).toBe(
      "[Output truncated: showing the last 1 lines (5 bytes); the MCP server kept only the last 1 MB of the output]\ntail\n",
    );
  });
});
