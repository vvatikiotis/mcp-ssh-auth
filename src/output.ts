/** The agent gets at most this many lines of a command's output… */
export const AGENT_MAX_LINES = 2000;
/** …and at most this many bytes. */
export const AGENT_MAX_BYTES = 50 * 1024;

const lineCount = (text: string) => (text === "" ? 0 : text.replace(/\n$/, "").split("\n").length);

/** True if `byte` continues a UTF-8 character (`10xxxxxx`); `undefined`, a read past the end, is not. */
const isContinuationByte = (byte: number | undefined) => byte !== undefined && (byte & 0xc0) === 0x80;

const LONGEST_CHARACTER = 4;

/** How many bytes at the start of `bytes`, which lost their beginning, are the rest of a UTF-8 character that the cut fell in. */
export const cutCharacterLength = (bytes: Uint8Array): number => {
  let length = 0;
  while (length < LONGEST_CHARACTER - 1 && isContinuationByte(bytes[length])) length++;
  return length;
};

/** The last `max` bytes of `text`, starting on a whole UTF-8 character. */
const lastBytes = (text: string, max: number): string => {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= max) return text;
  let start = bytes.length - max;
  while (isContinuationByte(bytes[start])) start++;
  return bytes.subarray(start).toString("utf8");
};

/** The last `max` lines of `text`; a final newline does not start another line. */
const lastLines = (text: string, max: number): string => {
  const trailing = text.endsWith("\n");
  const lines = (trailing ? text.slice(0, -1) : text).split("\n");
  if (lines.length <= max) return text;
  return lines.slice(-max).join("\n") + (trailing ? "\n" : "");
};

/** What the agent gets of a command's output. */
export interface AgentOutput {
  /** The result text: `shown`, with a notice first when anything was cut. */
  readonly text: string;
  /** The part of the output the agent sees. */
  readonly shown: string;
  /** True if `shown` lost the beginning of the output, here or already in the MCP server's 1 MB. */
  readonly cut: boolean;
}

/**
 * What the agent sees of a command's output: the last AGENT_MAX_LINES lines or AGENT_MAX_BYTES bytes,
 * whichever is less, with a notice first when anything was cut. `keptTruncated`: the output already
 * lost its beginning to the 1 MB the MCP server keeps in memory.
 */
export const cutForAgent = (out: string, keptTruncated: boolean): AgentOutput => {
  const shown = lastBytes(lastLines(out, AGENT_MAX_LINES), AGENT_MAX_BYTES);
  if (shown === out && !keptTruncated) return { text: out, shown, cut: false };
  const showing = `showing the last ${lineCount(shown)} lines (${Buffer.byteLength(shown)} bytes)`;
  const of = keptTruncated
    ? "; the MCP server kept only the last 1 MB of the output"
    : ` of ${lineCount(out)} lines (${Buffer.byteLength(out)} bytes)`;
  return { text: `[Output truncated: ${showing}${of}]\n${shown}`, shown, cut: true };
};

/** The result text of `cutForAgent`. */
export const outputForAgent = (out: string, keptTruncated: boolean): string => cutForAgent(out, keptTruncated).text;
