/**
 * How @aliou/pi-guardrails 0.24.2 applies its config to a tool call (extensions/guardrails/rules.ts and targets.ts, and
 * extensions/permission-gate/), for the tests of the shipped rules. It covers rules with `onlyIfExists: false` and
 * `respectCwd: false`, which every shipped rule sets: the path is tried in its cwd-relative, `~/` and absolute forms;
 * a regex pattern matches any form case-insensitively; a glob with no `/` matches the basename. A command is refused
 * by an auto-deny pattern that matches it: a regex (case-sensitive), or else a substring. guardrails also tries the
 * path that symlinks lead to; here each path is tried only as it is written.
 */
import { isAbsolute, join, matchesGlob, relative, resolve } from "node:path";

export interface Pattern {
  readonly pattern: string;
  readonly regex?: boolean;
  readonly description?: string;
}

export interface Rule {
  readonly id: string;
  readonly protection: "none" | "readOnly" | "noAccess";
  readonly patterns: ReadonlyArray<Pattern>;
  readonly allowedPatterns?: ReadonlyArray<Pattern>;
  readonly onlyIfExists?: boolean;
  readonly respectCwd?: boolean;
  readonly enabled?: boolean;
}

export interface Guardrails {
  readonly enabled?: boolean;
  readonly features?: { readonly policies?: boolean; readonly permissionGate?: boolean };
  readonly policies?: { readonly rules?: ReadonlyArray<Rule> };
  readonly permissionGate?: { readonly autoDenyPatterns?: ReadonlyArray<Pattern> };
}

/** Where a pi session runs. */
export interface PiFolders {
  readonly home: string;
  /** pi's working directory. */
  readonly cwd: string;
}

/** The tools of pi that each protection level refuses. */
export const BLOCKED_TOOLS: Record<Rule["protection"], string[]> = {
  noAccess: ["read", "write", "edit", "bash", "grep", "find", "ls"],
  readOnly: ["write", "edit", "bash"],
  none: [],
};

function forms(path: string, { home, cwd }: PiFolders): string[] {
  const expanded = path === "~" || path.startsWith("~/") ? home + path.slice(1) : path;
  const absolute = resolve(cwd, expanded);
  const out = new Set<string>();
  const rel = relative(cwd, absolute);
  if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) out.add(rel || ".");
  if (absolute === home) out.add("~");
  else if (absolute.startsWith(`${home}/`)) out.add(`~/${absolute.slice(home.length + 1)}`);
  out.add(absolute);
  return [...out];
}

function matches(pattern: Pattern, form: string): boolean {
  if (pattern.regex) return new RegExp(pattern.pattern, "i").test(form);
  return matchesGlob(pattern.pattern.includes("/") ? form : (form.split("/").pop() ?? form), pattern.pattern);
}

/** A project folder under `home`, as pi's working directory. */
export const inProject = (home: string): PiFolders => ({ home, cwd: join(home, "projects", "app") });

/** The id of the rule that refuses `tool` on `path` in a pi session in `folders`, or undefined when guardrails lets it through. */
export function refusedIn(config: Guardrails, folders: PiFolders, tool: string, path: string): string | undefined {
  const fs = forms(path, folders);
  const any = (patterns: ReadonlyArray<Pattern> | undefined) => (patterns ?? []).some((p) => fs.some((f) => matches(p, f)));
  const refusing = (config.policies?.rules ?? []).filter(
    (rule) =>
      (rule.enabled ?? true) &&
      BLOCKED_TOOLS[rule.protection].includes(tool) &&
      any(rule.patterns) &&
      !any(rule.allowedPatterns),
  );
  return (refusing.find((rule) => rule.protection === "noAccess") ?? refusing[0])?.id;
}

/** As `refusedIn`, for a pi session in a project folder under `home`. */
export const refusedBy = (config: Guardrails, tool: string, path: string, home: string): string | undefined =>
  refusedIn(config, inProject(home), tool, path);

/** The auto-deny pattern that refuses a bash command, or undefined when none does. */
export function autoDenied(config: Guardrails, command: string): Pattern | undefined {
  return (config.permissionGate?.autoDenyPatterns ?? []).find((p) =>
    p.regex ? new RegExp(p.pattern).test(command) : command.includes(p.pattern),
  );
}

const TAKES_TEXT_ONLY = ["echo", "printf", "tr"];

/** The files that guardrails reads in a bash command of plain words and quotes: each argument, and each redirect's target. */
function filesIn(command: string): string[] {
  const unquoted = command.replace(/'[^']*'|"[^"`$\\]*"/g, "");
  if (/[`(){}\\]|<<|>&/.test(unquoted)) throw new Error(`only plain words, quotes, pipes and redirects can be read: ${command}`);
  const parts = command.match(/&&|\|\||[;|\n]|>>|[<>]|(?:"[^"]*"|'[^']*'|[^\s"'<>;|&])+/g) ?? [];
  const files: string[] = [];
  let program: string | undefined;
  let redirected = false;
  for (const part of parts) {
    if (/^[<>]/.test(part)) redirected = true;
    else if (/^[;|&\n]/.test(part)) program = undefined;
    else {
      const word = part.replace(/"([^"]*)"|'([^']*)'/g, "$1$2");
      if (redirected) files.push(word);
      else if (program === undefined) program = word;
      else if (!TAKES_TEXT_ONLY.includes(program) && !word.startsWith("-")) files.push(word);
      redirected = false;
    }
  }
  return files;
}

/**
 * What refuses a bash command in a pi session in `folders`: the id of a rule, which guardrails tries first, or else the
 * description of an auto-deny pattern. Undefined when guardrails lets it through.
 */
export const commandRefusedBy = (config: Guardrails, folders: PiFolders, command: string): string | undefined =>
  filesIn(command)
    .map((file) => refusedIn(config, folders, "bash", file))
    .find((id) => id !== undefined) ?? autoDenied(config, command)?.description;
