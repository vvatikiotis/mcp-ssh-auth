/**
 * Path checks for the `api_*` tools ("Path checks" in features/api.feature): every check runs before anything is sent.
 */
import type { ApiProfile } from "./api-profiles.ts";

export type PathCheck =
  | { readonly ok: true; /** The normalised path, with its query string: what is sent. */ readonly path: string }
  | { readonly ok: false; readonly reason: string };

const refuse = (reason: string): PathCheck => ({ ok: false, reason });

/** The segments of a path, without its leading and trailing `/`: a trailing `/` never changes a match. */
const segmentsOf = (path: string) => path.replace(/^\/+|\/+$/g, "").split("/");

/** One pattern segment: `*` matches within the segment, everything else is literal; letter case is ignored. */
const segmentPattern = (segment: string) =>
  new RegExp(`^${segment.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")).join("[^/]*")}$`, "iu");

/** Does the glob `pattern` match `path` (both split into segments)? `**` matches any number of segments, even none. */
const matchSegments = (pattern: ReadonlyArray<string>, path: ReadonlyArray<string>): boolean => {
  const [head, ...rest] = pattern;
  if (head === undefined) return path.length === 0;
  if (head === "**") return path.some((_, i) => matchSegments(rest, path.slice(i))) || matchSegments(rest, []);
  const [first] = path;
  return first !== undefined && segmentPattern(head).test(first) && matchSegments(rest, path.slice(1));
};

/** Decode percent-escapes: a malformed escape stays as written, and bytes that are not UTF-8 become U+FFFD. */
const percentDecode = (text: string) =>
  text.replace(/(%[0-9a-f]{2})+/gi, (run) => Buffer.from(run.replaceAll("%", ""), "hex").toString("utf8"));

const pathPartOf = (path: string) => path.split(/[?#]/u, 1)[0] ?? "";

const otherSpelling = (path: string): string | undefined => {
  const pathPart = pathPartOf(path);
  const decoded = percentDecode(pathPart);
  if (decoded.includes(";")) return "';' (also as %3B)";
  if (pathPart.includes("%25") || /%[0-9a-f]{2}/iu.test(decoded)) return "an encoded '%' (%25)";
  if (/\p{Cc}/u.test(decoded)) return "an encoded control character";
  const isOddEnd = (segment: string) => /[ .]$/u.test(segment) && segment !== "." && segment !== "..";
  return decoded.split(/[/\\]/u).some(isOddEnd) ? "a segment that ends with a space or a dot" : undefined;
};

/**
 * Does the path part of `path` climb above its root `/` with `..`? Read as the URL parser reads it (`\` is `/`, and
 * `%2e` in any letter case is `.`), with repeated `/` merged, as the web server sees it.
 */
const climbsAboveRoot = (path: string) => {
  let depth = 0;
  for (const segment of pathPartOf(path).split(/[/\\]+/u)) {
    const dots = segment.toLowerCase().replaceAll("%2e", ".");
    if (dots === "..") depth -= 1;
    else if (dots !== "." && dots !== "") depth += 1;
    if (depth < 0) return true;
  }
  return false;
};

/** Why `path` is refused for climbing: base_url is named only when it has a path, which `path` cannot climb above. */
const climbReason = (baseUrl: URL, baseUrlAsWritten: string, path: string) => {
  const above = baseUrl.pathname === "/"
    ? ""
    : ` The path is relative to the profile's base_url, ${baseUrlAsWritten}, and nothing above it can be reached.`;
  return `path '${path}' climbs above '/' with '..'.${above} Remove the '..' that climbs.`;
};

export const checkPath = (
  { baseUrl, baseUrlAsWritten, denyPaths }: Pick<ApiProfile, "baseUrl" | "baseUrlAsWritten" | "denyPaths">,
  path: string,
): PathCheck => {
  if (!path.startsWith("/")) return refuse("path must start with '/'.");
  if (/[\p{Cc} ]/u.test(path)) return refuse("path must not contain a control character or a space.");
  if (/%(2f|5c)/i.test(path)) {
    return refuse("path must not contain an encoded '/' (%2F) or '\\' (%5C); web servers disagree on what these mean.");
  }
  if (climbsAboveRoot(path)) return refuse(climbReason(baseUrl, baseUrlAsWritten, path));
  const held = denyPaths.length === 0 ? undefined : otherSpelling(path);
  if (held !== undefined) {
    return refuse(`path must not contain ${held} when the API profile has deny_paths entries; web servers disagree on what it means.`);
  }
  // Each `\` becomes `/` and repeated `/` are merged, as many web servers do, before the URL parser resolves the `.` and
  // `..` segments, plain or percent-encoded: so what is matched is what the server sees.
  const merged = path.replace(/^[^?#]+/u, (pathPart) => pathPart.replace(/[/\\]+/gu, "/"));
  const url = URL.parse(baseUrl.origin + merged);
  // A backstop: once `path` starts with `/`, no known input changes the scheme, host or port.
  if (url === null || url.protocol !== baseUrl.protocol || url.hostname !== baseUrl.hostname || url.port !== baseUrl.port) {
    return refuse("path would send the request to another scheme, host or port than base_url.");
  }
  const decoded = segmentsOf(percentDecode(url.pathname));
  const denied = denyPaths.find((pattern) => matchSegments(segmentsOf(pattern), decoded));
  if (denied !== undefined) return refuse(`path '${url.pathname}' is blocked by deny_paths entry '${denied}'.`);
  return { ok: true, path: url.pathname + url.search };
};
