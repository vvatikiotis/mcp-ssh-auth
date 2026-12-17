/** What every tool of the MCP server returns, and how it fails. */
import { Data } from "effect";

/** A tool call failed; the agent gets `message` as an error result. */
export class ToolError extends Data.TaggedError("ToolError")<{ readonly message: string; readonly cause?: unknown }> {}

/** What a tool returns: the result text, and whether it is an error result. */
export interface ToolResult {
  readonly text: string;
  readonly isError?: boolean;
}
