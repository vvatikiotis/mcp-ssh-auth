/**
 * Tool arguments: each tool's arguments are one Effect Schema, which both checks a call and, as JSON Schema, is the
 * tool's MCP `inputSchema`. A call whose arguments do not match fails without doing anything.
 */
import { Effect, Schema, SchemaIssue } from "effect";
import { ToolError } from "./tool-result.ts";

/**
 * The rules made with `rule`, by their message annotation: how to word the failure, given the value the call passed;
 * `undefined` for the usual "Invalid arguments for …".
 */
const rules = new Map<string, (given: unknown) => string | undefined>();

/**
 * Annotations for a check whose failure the agent gets as its own text, not as "Invalid arguments for …": `message`
 * names the rule; `word` makes the error text from the value the call passed (default: `message` alone), or returns
 * `undefined` to give the usual "Invalid arguments for …" with `message`.
 */
export const rule = (message: string, word: (given: unknown) => string | undefined = () => message) => {
  rules.set(message, word);
  return { message };
};

const formatIssue = SchemaIssue.makeFormatterStandardSchemaV1();

type PathSegment = PropertyKey | { readonly key: PropertyKey };

/** The value at `path` in the arguments a call passed. */
const valueAt = (args: unknown, path: ReadonlyArray<PathSegment>) =>
  path.reduce<unknown>((value, segment) => {
    const key = typeof segment === "object" ? segment.key : segment;
    return typeof value === "object" && value !== null ? (value as Record<PropertyKey, unknown>)[key] : undefined;
  }, args);

/** Check a tool's arguments; on a mismatch the call fails without doing anything. */
export const decodeArgs = <S extends Schema.Top>(tool: string, schema: S, args: unknown) =>
  Schema.decodeUnknownEffect(schema)(args ?? {}, { onExcessProperty: "error" }).pipe(
    Effect.mapError((e) => {
      const [issue] = formatIssue(e.issue).issues;
      const worded = issue === undefined ? undefined : rules.get(issue.message)?.(valueAt(args, issue.path ?? []));
      if (worded !== undefined) return new ToolError({ message: worded });
      return new ToolError({ message: `Invalid arguments for ${tool}: ${e.message.replace(/\n\s*/g, " ")}` });
    }),
  ) as Effect.Effect<S["Type"], ToolError>;

/** A tool's MCP `inputSchema`: the JSON Schema of its arguments' Schema, which allows no other argument. */
export const inputSchema = (schema: Schema.Top) => {
  const { schema: json } = Schema.toJsonSchemaDocument(schema);
  const required = json.required as ReadonlyArray<string> | undefined;
  return {
    type: "object" as const,
    properties: (json.properties ?? {}) as Record<string, object>,
    ...(required === undefined || required.length === 0 ? {} : { required: [...required] }),
    additionalProperties: false,
  };
};
