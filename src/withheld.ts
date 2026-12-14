/** Withheld output: no result of a tool may carry a Credential or Access token used in that call. */
import { Redacted } from "effect";

/** The shortest piece of a Credential or Access token that counts when output starts with it. */
const MIN_SUFFIX = 4;

/**
 * True if `text` must be withheld because it carries `form`, one form of a Credential or Access token: it contains
 * `form`, or, when `text` lost its beginning (`truncated`), it starts with a suffix of `form` of at least MIN_SUFFIX
 * characters (the cut fell inside a printed `form`).
 */
export const mustWithhold = (text: string, form: Redacted.Redacted<string>, truncated: boolean): boolean => {
  const value = Redacted.value(form);
  if (text.includes(value)) return true;
  if (!truncated) return false;
  for (let n = Math.min(value.length - 1, text.length); n >= MIN_SUFFIX; n--) {
    if (text.startsWith(value.slice(value.length - n))) return true;
  }
  return false;
};

/** The error of a call whose result was withheld; it carries none of the result. */
export const WITHHELD_MESSAGE = "Output withheld: it contained a Credential or Access token used in this call.";
