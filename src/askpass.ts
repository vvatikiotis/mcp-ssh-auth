import { readFileSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** The askpass helper that ssh runs for a password prompt. See the comments in the script. */
export const ASKPASS_SCRIPT = fileURLToPath(new URL("./askpass.sh", import.meta.url));

/** The helper's bytes, read once when the MCP server starts: a later change to the file has no effect. */
export const ASKPASS_BYTES = readFileSync(ASKPASS_SCRIPT);

/** A private copy of the helper for one login, in a new folder of mode 0700; remove the folder afterwards. */
export const writeAskpassCopy = async (): Promise<{ readonly dir: string; readonly file: string }> => {
  const dir = await mkdtemp(join(tmpdir(), "ssh-secrets-mcp-askpass-"));
  const file = join(dir, "askpass.sh");
  await writeFile(file, ASKPASS_BYTES, { mode: 0o700, flag: "wx" });
  return { dir, file };
};
