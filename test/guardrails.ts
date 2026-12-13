/**
 * How @aliou/pi-guardrails 0.24.1 applies its config to a tool call (extensions/guardrails/rules.ts and
 * extensions/permission-gate/), for the tests of the shipped rules. It covers rules with `onlyIfExists: false` and
 * `respectCwd: false`, which every shipped rule sets: the path is tried in its cwd-relative, `~/` and absolute forms;
 * a regex pattern matches any form case-insensitively; a glob with no `/` matches the basename. A command is refused
 * by an auto-deny pattern that matches it: a regex (case-sensitive), or else a substring.
 */
import { isAbsolute, join, matchesGlob, relative, resolve } from "node:path";

export interface Pattern {
  pattern: string;
  regex?: boolean;
  description?: string;
}

export interface Rule {
  id: string;
  protection: "none" | "readOnly" | "noAccess";
  patterns: Pattern[];
  allowedPatterns?: Pattern[];
  onlyIfExists?: boolean;
  respectCwd?: boolean;
  enabled?: boolean;
}

export interface Guardrails {
  enabled?: boolean;
  features?: { policies?: boolean; permissionGate?: boolean };
  policies?: { rules?: Rule[] };
  permissionGate?: { autoDenyPatterns?: Pattern[] };
}

/** The tools of pi that each protection level refuses. */
export const BLOCKED_TOOLS: Record<Rule["protection"], string[]> = {
  noAccess: ["read", "write", "edit", "bash", "grep", "find", "ls"],
  readOnly: ["write", "edit", "bash"],
  none: [],
};

function forms(path: string, home: string): string[] {
  const cwd = join(home, "projects", "app");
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

/**
 * The id of the rule that refuses `tool` on `path`, or undefined when guardrails lets it through. `home` is the home
 * folder pi runs with; pi's working directory is a project folder under it.
 */
export function refusedBy(config: Guardrails, tool: string, path: string, home: string): string | undefined {
  const fs = forms(path, home);
  const any = (patterns: Pattern[] | undefined) => (patterns ?? []).some((p) => fs.some((f) => matches(p, f)));
  return (config.policies?.rules ?? []).find(
    (rule) =>
      (rule.enabled ?? true) &&
      BLOCKED_TOOLS[rule.protection].includes(tool) &&
      any(rule.patterns) &&
      !any(rule.allowedPatterns),
  )?.id;
}

/** The auto-deny pattern that refuses a bash command, or undefined when none does. */
export function autoDenied(config: Guardrails, command: string): Pattern | undefined {
  return (config.permissionGate?.autoDenyPatterns ?? []).find((p) =>
    p.regex ? new RegExp(p.pattern).test(command) : command.includes(p.pattern),
  );
}
