import { Effect } from "effect";
import { SecureRandom } from "effect/crypto";

/**
 * `size` bytes from `SecureRandom` as text: hex (2 characters a byte) or base64url (no padding), for names that
 * cannot be predicted. The MCP server provides Node's secure source; a test may provide fixed bytes.
 */
export const randomText = (size: number, encoding: "hex" | "base64url"): Effect.Effect<string, never, SecureRandom.SecureRandom> =>
  SecureRandom.SecureRandom.use((random) => random.randomBytes(size)).pipe(
    Effect.map((bytes) => Buffer.from(bytes).toString(encoding)),
  );
