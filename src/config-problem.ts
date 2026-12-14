/** How a problem in the config file is worded, for the config as a whole and for one API profile. */
import { Exit, type Schema, SchemaIssue } from "effect";

/** Every config error ends with this: the file is read once, at start. */
export const FIX_CONFIG = "Fix the file and restart the MCP server.";

/** The error text of a problem in `file`; `problem` starts with the field, if there is one. */
export const configProblem = (file: string, problem: string) => `${file}: ${problem}. ${FIX_CONFIG}`;

const format = SchemaIssue.makeFormatterStandardSchemaV1();

/** The first problem a Schema decode found: the dotted path of the field (`""` for the value itself) and the message. */
export const firstProblem = (issue: SchemaIssue.Issue): { readonly field: string; readonly message: string } => {
  const [first] = format(issue).issues;
  const path = (first?.path ?? []).map((segment) => String(typeof segment === "object" ? segment.key : segment));
  return { field: path.join("."), message: first?.message ?? "not valid" };
};

/** The issue of a failed Schema decode; `undefined` when it succeeded. */
export const issueOf = <A>(decoded: Exit.Exit<A, Schema.SchemaError>): SchemaIssue.Issue | undefined => {
  if (Exit.isSuccess(decoded)) return undefined;
  const error = Exit.findErrorOption(decoded);
  return error._tag === "Some" ? error.value.issue : undefined;
};
