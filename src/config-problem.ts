/** How a problem in the config file is worded, for the config as a whole and for one API profile. */
import { Exit, type Schema, SchemaIssue } from "effect";

/** Every config error ends with this: the file is read once, at start. */
export const FIX_CONFIG = "Fix the file and restart the MCP server.";

/** The error text of a problem in `file`; `problem` starts with the field, if there is one. */
export const configProblem = (file: string, problem: string) => `${file}: ${problem}. ${FIX_CONFIG}`;

/**
 * What a failed check found at `field`, a dotted path (`""` for the value checked itself): a problem in the file, or
 * none it could name. The second is a bug in the MCP server, not in the file.
 */
export type Problem =
  | { readonly _tag: "InFile"; readonly field: string; readonly message: string }
  | { readonly _tag: "Unnamed"; readonly field: string };

/** A problem in the file. */
export const inFile = (field: string, message: string): Problem => ({ _tag: "InFile", field, message });

const format = SchemaIssue.makeFormatterStandardSchemaV1();

/** The first problem a failed Schema decode found. */
export const problemOf = (failed: Exit.Exit<unknown, Schema.SchemaError>): Problem => {
  const error = Exit.findErrorOption(failed);
  if (error._tag === "None") return { _tag: "Unnamed", field: "" };
  const [first] = format(error.value.issue).issues;
  const field = (first?.path ?? []).map((segment) => String(typeof segment === "object" ? segment.key : segment)).join(".");
  return first === undefined ? { _tag: "Unnamed", field } : inFile(field, first.message);
};

/** `problem`, found by a check of the part of the file at `prefix`, with its field made relative to the whole. */
export const under = (prefix: string, problem: Problem): Problem => ({
  ...problem,
  field: problem.field === "" ? prefix : `${prefix}.${problem.field}`,
});

/**
 * The error text of `problem` in `file`: "<file>: <field>: <message>. Fix the file and restart the MCP server.", or,
 * for an Unnamed problem, that the field could not be checked and the bug is to be reported.
 */
export const problemText = (file: string, problem: Problem): string => {
  const at = problem.field === "" ? "" : `${problem.field}: `;
  switch (problem._tag) {
    case "InFile":
      return configProblem(file, `${at}${problem.message}`);
    case "Unnamed":
      return `${file}: ${at}could not be checked. This is a bug in the MCP server, not a problem in the file: report it.`;
  }
};
