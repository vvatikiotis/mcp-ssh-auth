/** The agent gets at most this many lines of a command's output… */
export const AGENT_MAX_LINES = 2000;
/** …and at most this many bytes. */
export const AGENT_MAX_BYTES = 50 * 1024;

const lineCount = (text: string) => (text === "" ? 0 : text.replace(/\n$/, "").split("\n").length);

/** The last `max` bytes of `text`, starting on a whole UTF-8 character. */
const lastBytes = (text: string, max: number): string => {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= max) return text;
  let start = bytes.length - max;
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++;
  return bytes.subarray(start).toString("utf8");
};

/** The last `max` lines of `text`; a final newline does not start another line. */
const lastLines = (text: string, max: number): string => {
  const trailing = text.endsWith("\n");
  const lines = (trailing ? text.slice(0, -1) : text).split("\n");
  if (lines.length <= max) return text;
  return lines.slice(-max).join("\n") + (trailing ? "\n" : "");
};

/**
 * What the agent sees of a command's output: the last AGENT_MAX_LINES lines or AGENT_MAX_BYTES bytes,
 * whichever is less, with a notice first when anything was cut. `keptTruncated`: the output already
 * lost its beginning to the 1 MB the MCP server keeps in memory.
 */
export const outputForAgent = (out: string, keptTruncated: boolean): string => {
  const shown = lastBytes(lastLines(out, AGENT_MAX_LINES), AGENT_MAX_BYTES);
  if (shown === out && !keptTruncated) return out;
  const showing = `showing the last ${lineCount(shown)} lines (${Buffer.byteLength(shown)} bytes)`;
  const of = keptTruncated
    ? "; the MCP server kept only the last 1 MB of the output"
    : ` of ${lineCount(out)} lines (${Buffer.byteLength(out)} bytes)`;
  return `[Output truncated: ${showing}${of}]\n${shown}`;
};
