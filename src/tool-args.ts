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

const isObject = (value: unknown): value is object => typeof value === "object" && value !== null;

const hasKey = <K extends PropertyKey>(value: object, key: K): value is Record<K, unknown> => key in value;

/** The value at `path` in the arguments a call passed. */
const valueAt = (args: unknown, path: ReadonlyArray<PathSegment>) =>
  path.reduce<unknown>((value, segment) => {
    const key = typeof segment === "object" ? segment.key : segment;
    return isObject(value) && hasKey(value, key) ? value[key] : undefined;
  }, args);

/** Check a tool's arguments, with a Schema that needs no service to decode; on a mismatch the call fails without doing anything. */
export const decodeArgs = <S extends Schema.ConstraintDecoder<unknown>>(tool: string, schema: S, args: unknown) =>
  Schema.decodeUnknownEffect(schema)(args ?? {}, { onExcessProperty: "error" }).pipe(
    Effect.mapError((e) => {
      const [issue] = formatIssue(e.issue).issues;
      const worded = issue === undefined ? undefined : rules.get(issue.message)?.(valueAt(args, issue.path ?? []));
      if (worded !== undefined) return new ToolError({ message: worded, cause: e });
      return new ToolError({ message: `Invalid arguments for ${tool}: ${e.message.replace(/\n\s*/g, " ")}`, cause: e });
    }),
  );

const isMapping = (value: unknown): value is object => isObject(value) && !Array.isArray(value);

const isSchemaMap = (value: unknown): value is Record<string, object> => isMapping(value) && Object.values(value).every(isMapping);

const isStringList = (value: unknown): value is ReadonlyArray<string> =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

/**
 * A tool's MCP `inputSchema`: the JSON Schema of its arguments' Schema, which allows no other argument. Throws when
 * that JSON Schema's `properties` are not schema objects or its `required` is not a list of names: a bug in the
 * arguments' Schema. The tool list is built when `src/server.ts` loads, so the MCP server then does not start.
 */
export const inputSchema = (schema: Schema.Constraint) => {
  const { schema: json } = Schema.toJsonSchemaDocument(schema);
  const { properties = {}, required = [] } = json;
  if (!isSchemaMap(properties) || !isStringList(required)) {
    throw new Error(`The arguments' Schema does not make an MCP inputSchema: ${JSON.stringify({ properties, required })}`);
  }
  return {
    type: "object" as const,
    properties,
    ...(required.length === 0 ? {} : { required: [...required] }),
    additionalProperties: false,
  };
};
