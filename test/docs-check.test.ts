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
    const spec = { path: "SPEC.md", text: "# Spec\n\nThe agent tools run here.\n" };
    expect(checkDocs([glossary, spec])).toEqual([
      { file: "SPEC.md", line: 3, reason: `banned phrase "agent tools": say "the harness's tools" or "the MCP server's tools"` },
    ]);
  });

  test('"server" is reported unless it is the MCP server, a web server or an authorization server', () => {
    const spec = {
      path: "SPEC.md",
      text: [
        "The MCP server starts. MCP servers start.",
        "Web servers and an authorization server differ.",
        "The server name is fixed. Servers vary.",
      ].join("\n"),
    };
    expect(checkDocs([glossary, spec]).map((f) => [f.line, f.reason])).toEqual([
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
    const findings = checkDocs([glossary, { path: "SPEC.md", text: line }]);
    expect(findings.map((f) => f.reason.split(":")[0])).toEqual([`banned phrase "${phrase}"`]);
  });

  test("code spans and fenced code blocks are not checked", () => {
    const spec = {
      path: "SPEC.md",
      text: [
        "Effect's own `McpServer` and `agent tools` are code.",
        "  ```yaml",
        "  server: agent tools",
        "  ```",
        "The server is back in prose.",
      ].join("\n"),
    };
    expect(checkDocs([glossary, spec]).map((f) => f.line)).toEqual([5]);
  });
});

describe("bold words", () => {
  test("bold is allowed only on glossary terms, their plurals and the Given/When/Then/And keywords", () => {
    const spec = {
      path: "SPEC.md",
      text: [
        "**Given** a **Host** **When** two **Hosts** **Then** it runs **And** stops.",
        "This is **important**, and so is **host**.",
      ].join("\n"),
    };
    expect(checkDocs([glossary, spec])).toEqual([
      { file: "SPEC.md", line: 2, reason: `bold "important" is not a GLOSSARY.md term` },
      { file: "SPEC.md", line: 2, reason: `bold "host" is not a GLOSSARY.md term` },
    ]);
  });
});

describe("dates in SPEC.md", () => {
  test("a date in SPEC.md is reported with file, line and reason", () => {
    const spec = { path: "SPEC.md", text: "# Spec\n\nThe check passed on 2026-12-15.\n" };
    expect(checkDocs([glossary, spec])).toEqual([
      { file: "SPEC.md", line: 3, reason: `date "2026-12-15": SPEC.md states behavior, not when something happened` },
    ]);
  });

  test("a date in a code span or a fenced code block is not reported", () => {
    const spec = {
      path: "SPEC.md",
      text: ["Backups go to `/var/backups/2026-12-15/`.", "```text", "2026-12-15", "```", "Passed 2026-12-16."].join("\n"),
    };
    expect(checkDocs([glossary, spec]).map((f) => f.line)).toEqual([5]);
  });

  test("a date in another checked doc is not reported", () => {
    const docs = ["Operator-Guide.md", "harness/pi/README.md", "docs/adr/0001-x.md"].map((path) => ({
      path,
      text: "# Doc\n\nIt was dropped on 2026-12-12.\n",
    }));
    expect(checkDocs([glossary, ...docs])).toEqual([]);
  });
});

describe("links to sections", () => {
  const spec = {
    path: "SPEC.md",
    text: ["# Spec", "", "## Release check: harness setup", "", "### Calling a REST API", ""].join("\n"),
  };

  test("a Markdown link must name a heading of the doc it points to", () => {
    const adr = {
      path: "docs/adr/0001-x.md",
      text: [
        "See [the check](../../SPEC.md#release-check-harness-setup) and [APIs](../../SPEC.md#calling-a-rest-api).",
        "See [gone](../../SPEC.md#connecting), [missing](../../NOPE.md#x) and [here](#nowhere).",
      ].join("\n"),
    };
    expect(checkDocs([glossary, spec, adr])).toEqual([
      { file: "docs/adr/0001-x.md", line: 2, reason: `link "../../SPEC.md#connecting": SPEC.md has no section "connecting"` },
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
    expect(checkDocs([glossary, { ...spec, text: `${spec.text}\n${text}` }])).toEqual([
      { file: "SPEC.md", line: 7, reason: `section "Connecting" does not exist` },
      { file: "SPEC.md", line: 8, reason: `section "Known gap in pi" does not exist` },
      { file: "SPEC.md", line: 8, reason: `section "Proposed" does not exist` },
    ]);
  });
});
