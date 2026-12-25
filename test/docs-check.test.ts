import { describe, expect, test } from "vitest";
import { checkDocs } from "../scripts/docs-check.ts";

const glossary = {
  path: "GLOSSARY.md",
  text: [
    "# Glossary",
    "",
    "## Language",
    "",
    "**Host**:",
    "A Host.",
    "_Avoid_: server, machine",
    "",
    "**Harness**:",
    "A Harness.",
    "_Avoid_: client, agent app, host app",
    "",
  ].join("\n"),
};

describe("banned phrases", () => {
  test("a banned phrase is reported with file, line and reason", () => {
    const guide = { path: "Operator-Guide.md", text: "# Guide\n\nThe agent tools run here.\n" };
    expect(checkDocs([glossary, guide])).toEqual([
      { file: "Operator-Guide.md", line: 3, reason: `banned phrase "agent tools": say "the harness's tools" or "the MCP server's tools"` },
    ]);
  });

  test('"server" is reported unless it is the MCP server, a web server or an authorization server', () => {
    const guide = {
      path: "Operator-Guide.md",
      text: [
        "The MCP server starts. MCP servers start.",
        "Web servers and an authorization server differ.",
        "The server name is fixed. Servers vary.",
      ].join("\n"),
    };
    expect(checkDocs([glossary, guide]).map((f) => [f.line, f.reason])).toEqual([
      [3, `banned phrase "server": say "MCP server"`],
      [3, `banned phrase "server": say "MCP server"`],
    ]);
  });

  test.each([
    ["The agent's tools run here.", "agent's tools"],
    ["Harness tools run here.", "harness tools"],
    ["MCP tools run here.", "MCP tools"],
    ["The entry holds a static token.", "static token"],
    ["Add it to the whitelist.", "whitelist"],
    ["Add it to the host list.", "host list"],
    ["Read it from the secret store.", "secret store"],
    ["Read it from the vault.", "vault"],
    ["Read it from the keychain.", "keychain"],
    ["Read it from a password manager.", "password manager"],
    ["A malicious agent tries.", "malicious agent"],
    ["A rogue agent tries.", "rogue agent"],
    ["It keeps a session token.", "session token"],
    ["It logs in as the remote user.", "remote user"],
    ["It logs in as the SSH user.", "SSH user"],
    ["The daemon starts.", "daemon"],
    ["The backend starts.", "backend"],
    ["Each API config names a Host.", "API config"],
    ["A human approves it.", "human"],
    ["The agent app starts the MCP server.", "agent app"],
    ["The host app starts the MCP server.", "host app"],
  ])("%j is reported as %j", (line, phrase) => {
    const findings = checkDocs([glossary, { path: "Operator-Guide.md", text: line }]);
    expect(findings.map((f) => f.reason.split(":")[0])).toEqual([`banned phrase "${phrase}"`]);
  });

  test("code spans and fenced code blocks are not checked", () => {
    const guide = {
      path: "Operator-Guide.md",
      text: [
        "Effect's own `McpServer` and `agent tools` are code.",
        "  ```yaml",
        "  server: agent tools",
        "  ```",
        "The server is back in prose.",
      ].join("\n"),
    };
    expect(checkDocs([glossary, guide]).map((f) => f.line)).toEqual([5]);
  });
});

describe("bold words", () => {
  test("bold is allowed only on glossary terms and their plurals", () => {
    const guide = {
      path: "Operator-Guide.md",
      text: [
        "**Given** a **Host** or two **Hosts**.",
        "This is **important**, and so is **host**.",
      ].join("\n"),
    };
    expect(checkDocs([glossary, guide])).toEqual([
      { file: "Operator-Guide.md", line: 1, reason: `bold "Given" is not a GLOSSARY.md term` },
      { file: "Operator-Guide.md", line: 2, reason: `bold "important" is not a GLOSSARY.md term` },
      { file: "Operator-Guide.md", line: 2, reason: `bold "host" is not a GLOSSARY.md term` },
    ]);
  });
});

describe("dates in features/", () => {
  test("a date in a feature file is reported with file, line and reason", () => {
    const feature = { path: "features/run.feature", text: "Feature: Run\n\n  The check passed on 2026-12-15.\n" };
    expect(checkDocs([glossary, feature])).toEqual([
      {
        file: "features/run.feature",
        line: 3,
        reason: `date "2026-12-15": features/ states behavior, not when something happened`,
      },
    ]);
  });

  test("a date in a code span is not reported", () => {
    const feature = {
      path: "features/run.feature",
      text: ["Backups go to `/var/backups/2026-12-15/`.", "Passed 2026-12-16."].join("\n"),
    };
    expect(checkDocs([glossary, feature]).map((f) => f.line)).toEqual([2]);
  });

  test("a date in another checked doc is not reported", () => {
    const docs = ["Operator-Guide.md", "harness/pi/README.md", "docs/adr/0001-x.md"].map((path) => ({
      path,
      text: "# Doc\n\nIt was dropped on 2026-12-12.\n",
    }));
    expect(checkDocs([glossary, ...docs])).toEqual([]);
  });
});

describe("feature files", () => {
  const feature = {
    path: "features/api.feature",
    text: [
      "@area-api",
      "Feature: API",
      "  @id-api-sent-by-mcp-server @approved",
      "  Scenario: The MCP server sends the request",
      "    See `id-api-gone` and `features/api.feature`.",
      "    Then the daemon answers",
    ].join("\n"),
  };

  test("a tag line is not prose, the other lines are", () => {
    expect(checkDocs([glossary, feature]).map((f) => [f.line, f.reason])).toEqual([
      [5, "scenario `id-api-gone` does not exist"],
      [6, `banned phrase "daemon": say "MCP server"`],
    ]);
  });

  test("a scenario ID or feature file that a doc names must exist", () => {
    const guide = {
      path: "Operator-Guide.md",
      text: [
        "# Guide",
        "See `id-api-sent-by-mcp-server`, `features/api.feature` and `api.feature`.",
        "See `id-api-sent`, `features/gone.feature` and `gone.feature`.",
        "An ID is `@id-<area>-<slug>`, in `features/<area>.feature`.",
      ].join("\n"),
    };
    expect(checkDocs([glossary, { ...feature, text: feature.text.split("\n").slice(0, 4).join("\n") }, guide])).toEqual([
      { file: "Operator-Guide.md", line: 3, reason: "scenario `id-api-sent` does not exist" },
      { file: "Operator-Guide.md", line: 3, reason: "feature file `features/gone.feature` does not exist" },
      { file: "Operator-Guide.md", line: 3, reason: "feature file `gone.feature` does not exist" },
    ]);
  });

  test("docs/macos-checks.md is checked only for the scenario IDs and feature files it names", () => {
    const checks = { path: "docs/macos-checks.md", text: "# Checks\n\n**Ask** the daemon (`id-api-gone`).\n" };
    expect(checkDocs([glossary, checks])).toEqual([
      { file: "docs/macos-checks.md", line: 3, reason: "scenario `id-api-gone` does not exist" },
    ]);
  });
});

describe("links to sections", () => {
  const guide = {
    path: "Operator-Guide.md",
    text: ["# Guide", "", "## Release check: harness setup", "", "### Calling a REST API", ""].join("\n"),
  };

  test("a Markdown link must name a heading of the doc it points to", () => {
    const adr = {
      path: "docs/adr/0001-x.md",
      text: [
        "See [the check](../../Operator-Guide.md#release-check-harness-setup) and [APIs](../../Operator-Guide.md#calling-a-rest-api).",
        "See [gone](../../Operator-Guide.md#connecting), [missing](../../NOPE.md#x) and [here](#nowhere).",
      ].join("\n"),
    };
    expect(checkDocs([glossary, guide, adr])).toEqual([
      { file: "docs/adr/0001-x.md", line: 2, reason: `link "../../Operator-Guide.md#connecting": Operator-Guide.md has no section "connecting"` },
      { file: "docs/adr/0001-x.md", line: 2, reason: `link "../../NOPE.md#x": NOPE.md is not a checked doc` },
      { file: "docs/adr/0001-x.md", line: 2, reason: `link "#nowhere": docs/adr/0001-x.md has no section "nowhere"` },
    ]);
  });

  test("a quoted section name after see, in, under, of or to must be a heading of a checked doc", () => {
    const text = [
      `Fails (see "Release check: harness setup"), as in "Calling a REST API" and "Connecting".`,
      `See "Known gap in pi" under "Proposed"; subject to "Calling a REST API".`,
      `It fails with "no pass entry", or for example "name does not match".`,
    ].join("\n");
    expect(checkDocs([glossary, { ...guide, text: `${guide.text}\n${text}` }])).toEqual([
      { file: "Operator-Guide.md", line: 7, reason: `section "Connecting" does not exist` },
      { file: "Operator-Guide.md", line: 8, reason: `section "Known gap in pi" does not exist` },
      { file: "Operator-Guide.md", line: 8, reason: `section "Proposed" does not exist` },
    ]);
  });
});
