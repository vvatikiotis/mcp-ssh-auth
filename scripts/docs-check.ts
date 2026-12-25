/**
 * Docs drift check: flags wording in features/, GLOSSARY.md, AGENTS.md, Operator-Guide.md, CODING_STANDARDS.md,
 * IMPLEMENTATION_STANDARDS.md, docs/TESTING_STANDARDS.md, harness/claude-code/README.md, harness/pi/README.md and
 * docs/adr/ that breaks the rules in AGENTS.md ("Writing the docs"). In those and in docs/macos-checks.md, it also
 * flags a scenario ID or feature file that does not exist.
 *
 * Usage: node scripts/docs-check.ts [repo root]. Prints `file:line: reason` per finding; exits 1 if any.
 */

import { readdir, readFile } from "node:fs/promises";
import { join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface Doc {
  readonly path: string;
  readonly text: string;
}

export interface Finding {
  readonly file: string;
  readonly line: number;
  readonly reason: string;
}

interface BannedPhrase {
  readonly phrase: string;
  readonly instead: string;
  /** Matches the phrase; by default the phrase itself, or its plural, as whole words in any letter case. */
  readonly pattern?: RegExp;
}

/**
 * The curated banned phrases. Not the glossary's _Avoid_ lists: words like "key", "token" and "session" have
 * legitimate compound uses ("bearer token", "token endpoint", "pi session").
 */
export const bannedPhrases: ReadonlyArray<BannedPhrase> = [
  { phrase: "agent tools", instead: `"the harness's tools" or "the MCP server's tools"` },
  { phrase: "agent's tools", instead: `"the harness's tools" or "the MCP server's tools"`, pattern: /\bagent['’]s tools\b/gi },
  { phrase: "harness tools", instead: `"the harness's tools"` },
  { phrase: "MCP tools", instead: `"the MCP server's tools"` },
  { phrase: "agent app", instead: `"Harness"` },
  { phrase: "host app", instead: `"Harness"` },
  {
    phrase: "server",
    instead: `"MCP server"`,
    pattern: /(?<!\b(?:MCP|web|authorization) )\bservers?\b/gi,
  },
  { phrase: "daemon", instead: `"MCP server"` },
  { phrase: "backend", instead: `"MCP server"` },
  { phrase: "static token", instead: `"Credential"` },
  { phrase: "session token", instead: `"Access token"` },
  { phrase: "whitelist", instead: `"Allowlist"` },
  { phrase: "host list", instead: `"Allowlist"` },
  { phrase: "secret store", instead: `"Secrets store"` },
  { phrase: "vault", instead: `"Secrets store"` },
  { phrase: "keychain", instead: `"Secrets store"` },
  { phrase: "password manager", instead: `"Secrets store"` },
  { phrase: "malicious agent", instead: `"Misled agent"` },
  { phrase: "rogue agent", instead: `"Misled agent"` },
  { phrase: "remote user", instead: `"Login user"` },
  { phrase: "SSH user", instead: `"Login user"` },
  { phrase: "API config", instead: `"API profile"` },
  { phrase: "human", instead: `"Operator"`, pattern: /\bhumans?\b(?!-)/gi },
];

function phrasePattern({ phrase, pattern }: BannedPhrase): RegExp {
  return pattern ?? new RegExp(`\\b${phrase.replace(/ /g, "\\s+")}s?\\b`, "gi");
}

interface ProseLine {
  readonly line: number;
  /** The line as written. */
  readonly raw: string;
  /** The line with code spans blanked out. */
  readonly text: string;
}

/** The lines of a Markdown doc with fenced code blocks dropped and code spans blanked out. */
function proseLines(text: string): ProseLine[] {
  const lines: ProseLine[] = [];
  let fence: string | undefined;
  text.split("\n").forEach((raw, index) => {
    const marker = /^\s*(`{3,}|~{3,})/.exec(raw)?.[1];
    if (fence !== undefined) {
      if (marker !== undefined && marker[0] === fence[0] && marker.length >= fence.length) fence = undefined;
      return;
    }
    if (marker !== undefined) {
      fence = marker;
      return;
    }
    lines.push({ line: index + 1, raw, text: raw.replace(/(`+)[^`]*?\1/g, "") });
  });
  return lines;
}

/** The terms GLOSSARY.md defines: each definition starts with a line `**Term**:`. */
function glossaryTerms(docs: ReadonlyArray<Doc>): Set<string> {
  const glossary = docs.find((doc) => doc.path === "GLOSSARY.md");
  const terms = [...(glossary?.text.matchAll(/^\*\*([^*]+)\*\*:\s*$/gm) ?? [])].map((match) => match[1] ?? "");
  return new Set(terms.flatMap((term) => [term, `${term}s`]));
}

/** The headings of a doc, as written. */
function headings(doc: Doc): string[] {
  return proseLines(doc.text).flatMap(({ raw }) => {
    const heading = /^#{1,6}\s+(.*?)\s*$/.exec(raw)?.[1];
    return heading === undefined ? [] : [heading];
  });
}

/** GitHub's anchors for a doc's headings: lower case, punctuation dropped, spaces as `-`, repeats numbered. */
function anchors(doc: Doc): Set<string> {
  const seen = new Map<string, number>();
  return new Set(
    headings(doc).map((heading) => {
      const slug = heading
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s_-]/gu, "")
        .replace(/\s/g, "-");
      const count = seen.get(slug) ?? 0;
      seen.set(slug, count + 1);
      return count === 0 ? slug : `${slug}-${count}`;
    }),
  );
}

function checkLink(doc: Doc, target: string, byPath: ReadonlyMap<string, Doc>): string | undefined {
  const hash = target.indexOf("#");
  if (hash === -1 || /^[a-z][a-z0-9+.-]*:/i.test(target)) return undefined;
  const file = target.slice(0, hash);
  const anchor = target.slice(hash + 1);
  const path = file === "" ? doc.path : posix.normalize(posix.join(posix.dirname(doc.path), file));
  const linked = byPath.get(path);
  if (linked === undefined) return `link "${target}": ${path} is not a checked doc`;
  if (!anchors(linked).has(anchor)) return `link "${target}": ${path} has no section "${anchor}"`;
  return undefined;
}

/**
 * Quoted section names: a run of quoted phrases, joined by commas, "and" or "or", right after see, in, under,
 * of or to. Other quoted text (error messages, examples) is left alone.
 */
const sectionReference = /\b(?:see|in|under|of|to) ((?:"[^"]+"(?:,? (?:and|or) |, )?)+)/gi;

const isFeature = (doc: Doc) => doc.path.startsWith("features/");

/** Holds commands and results, not prose under the wording rules: only the names in it are checked. */
const MACOS_CHECKS = "docs/macos-checks.md";

/** The scenario IDs and feature files that a doc names in code spans, such as `id-run-output` and `run.feature`. */
function checkNames(docs: ReadonlyArray<Doc>): Finding[] {
  const features = docs.filter(isFeature);
  const ids = new Set(features.flatMap((doc) => [...doc.text.matchAll(/@(id-[a-z0-9-]+)/g)].map((match) => match[1])));
  const files = new Set(features.map((doc) => doc.path));
  return docs.flatMap((doc) =>
    proseLines(doc.text).flatMap(({ line, raw }) =>
      [...raw.matchAll(/(`+)([^`]*?)\1/g)].flatMap(([, , span = ""]) => {
        if (/^id-[a-z0-9-]+$/.test(span) && !ids.has(span)) {
          return [{ file: doc.path, line, reason: `scenario \`${span}\` does not exist` }];
        }
        const file = /^(?:features\/)?([a-z0-9-]+\.feature)$/.exec(span)?.[1];
        if (file !== undefined && !files.has(`features/${file}`)) {
          return [{ file: doc.path, line, reason: `feature file \`${span}\` does not exist` }];
        }
        return [];
      }),
    ),
  );
}

export function checkDocs(docs: ReadonlyArray<Doc>): Finding[] {
  const order = new Map(docs.map((doc, index) => [doc.path, index]));
  const position = (finding: Finding) => order.get(finding.file) ?? 0;
  return [...checkWording(docs.filter((doc) => doc.path !== MACOS_CHECKS)), ...checkNames(docs)].sort(
    (a, b) => position(a) - position(b) || a.line - b.line,
  );
}

function checkWording(docs: ReadonlyArray<Doc>): Finding[] {
  const findings: Finding[] = [];
  const sections = new Set(docs.flatMap(headings));
  const allowedBold = glossaryTerms(docs);
  const byPath = new Map(docs.map((doc) => [doc.path, doc]));
  for (const doc of docs) {
    for (const { line, text } of proseLines(doc.text)) {
      // A glossary _Avoid_ line lists the banned words on purpose; a tag line of a feature file holds IDs, not prose.
      if (text.startsWith("_Avoid_:") || (isFeature(doc) && /^\s*@/.test(text))) continue;
      for (const banned of bannedPhrases) {
        for (const _ of text.matchAll(phrasePattern(banned))) {
          findings.push({ file: doc.path, line, reason: `banned phrase "${banned.phrase}": say ${banned.instead}` });
        }
      }
      for (const [, bold = ""] of text.matchAll(/\*\*([^*]+)\*\*/g)) {
        if (!allowedBold.has(bold)) {
          findings.push({ file: doc.path, line, reason: `bold "${bold}" is not a GLOSSARY.md term` });
        }
      }
      for (const [, target = ""] of text.matchAll(/\]\(([^)\s]+)\)/g)) {
        const reason = checkLink(doc, target, byPath);
        if (reason !== undefined) findings.push({ file: doc.path, line, reason });
      }
      // features/ states behavior and its status only; when something happened lives in issues, PRs and commits.
      for (const [date] of isFeature(doc) ? text.matchAll(/\b\d{4}-\d{2}-\d{2}\b/g) : []) {
        findings.push({ file: doc.path, line, reason: `date "${date}": features/ states behavior, not when something happened` });
      }
      for (const [, run = ""] of text.matchAll(sectionReference)) {
        for (const [, section = ""] of run.matchAll(/"([^"]+)"/g)) {
          if (!sections.has(section)) findings.push({ file: doc.path, line, reason: `section "${section}" does not exist` });
        }
      }
    }
  }
  return findings;
}

/**
 * The checked docs under `root`: features/*.feature, GLOSSARY.md, AGENTS.md, Operator-Guide.md, CODING_STANDARDS.md,
 * IMPLEMENTATION_STANDARDS.md, docs/TESTING_STANDARDS.md, docs/macos-checks.md, harness/claude-code/README.md,
 * harness/pi/README.md and docs/adr/*.md, whichever exist.
 */
export async function readDocs(root: string): Promise<Doc[]> {
  const filesIn = async (folder: string, extension: string) =>
    (await readdir(join(root, folder)).catch(() => []))
      .filter((name) => name.endsWith(extension))
      .sort()
      .map((name) => `${folder}/${name}`);
  const paths = [
    ...(await filesIn("features", ".feature")),
    "GLOSSARY.md",
    "AGENTS.md",
    "Operator-Guide.md",
    "CODING_STANDARDS.md",
    "IMPLEMENTATION_STANDARDS.md",
    "docs/TESTING_STANDARDS.md",
    MACOS_CHECKS,
    "harness/claude-code/README.md",
    "harness/pi/README.md",
    ...(await filesIn("docs/adr", ".md")),
  ];
  const docs = await Promise.all(
    paths.map(async (path) => {
      const text = await readFile(join(root, path), "utf8").catch(() => undefined);
      return text === undefined ? [] : [{ path, text }];
    }),
  );
  return docs.flat();
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const findings = checkDocs(await readDocs(process.argv[2] ?? process.cwd()));
  for (const { file, line, reason } of findings) console.log(`${file}:${line}: ${reason}`);
  process.exitCode = findings.length === 0 ? 0 : 1;
}
