/** Withheld output: no result of a tool may carry a Credential or Access token used in that call. */

/** The shortest piece of a Credential or Access token that counts when output starts with it. */
const MIN_SUFFIX = 4;

/**
 * True if `text` contains `secret`. When `text` lost its beginning (`truncated`), also true if it starts with a
 * suffix of `secret` of at least MIN_SUFFIX characters: the cut fell inside a printed `secret`.
 */
export const containsSecret = (text: string, secret: string, truncated: boolean): boolean => {
  if (text.includes(secret)) return true;
  if (!truncated) return false;
  for (let n = Math.min(secret.length - 1, text.length); n >= MIN_SUFFIX; n--) {
    if (text.startsWith(secret.slice(secret.length - n))) return true;
  }
  return false;
};

/** The error of a call whose result was withheld; it carries none of the result. */
export const WITHHELD_MESSAGE = "Output withheld: it contained a Credential or Access token used in this call.";
