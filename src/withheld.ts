/** Withheld output: no result of a tool may carry a Credential or Access token used in that call. */
import { Redacted } from "effect";
import { cutCharacterLength } from "./output.ts";

/** The shortest piece of a Credential or Access token that counts when output starts with it. */
const MIN_SUFFIX = 4;

const BACKSLASH = 0x5c;
const LETTER_U = 0x75;
const SHORT_ESCAPES: ReadonlyArray<number> = [0x22, BACKSLASH, 0x2f];
const LONGEST_ESCAPE = String.raw`\u002f`.length;

type LengthsFound = Uint32Array;

const addTo = (lengths: LengthsFound, n: number) => {
  lengths[n >>> 5] = (lengths[n >>> 5] ?? 0) | (1 << (n & 31));
};

const isIn = (lengths: LengthsFound, n: number) => (((lengths[n >>> 5] ?? 0) >>> (n & 31)) & 1) === 1;

const addLonger = (lengths: LengthsFound, after: LengthsFound | undefined, next: LengthsFound): boolean => {
  if (after === undefined) return false;
  let carry = 0;
  let added = 0;
  for (let i = 0; i < lengths.length; i++) {
    const bits = lengths[i] ?? 0;
    const longer = ((bits << 1) | carry) & (after[i] ?? 0);
    next[i] = (next[i] ?? 0) | longer;
    added |= longer;
    carry = bits >>> 31;
  }
  return added !== 0;
};

interface Escape {
  readonly code: number;
  readonly length: number;
}

const escapesAt = (text: string, at: number): ReadonlyArray<Escape> => {
  const next = text.charCodeAt(at + 1);
  if (SHORT_ESCAPES.includes(next)) return [{ code: next, length: 2 }];
  const digits = next === LETTER_U ? text.slice(at + 2, at + LONGEST_ESCAPE) : "";
  return /^[0-9a-f]{4}$/iu.test(digits) ? [{ code: Number.parseInt(digits, 16), length: LONGEST_ESCAPE }] : [];
};

const lengthsOfCutEscape = (text: string, code: number): ReadonlyArray<number> => {
  const escape = `\\u${code.toString(16).padStart(4, "0")}`;
  const start = text.slice(0, LONGEST_ESCAPE - 1).replace(/[A-F]/gu, (digit) => digit.toLowerCase());
  return [1, 2, 3, 4, 5].filter((n) => start.length >= n && escape.endsWith(start.slice(0, n)));
};

const noLengths = (form: string): LengthsFound => new Uint32Array((form.length >>> 5) + 1);

const lengthsAfterEach = (form: string): ReadonlyMap<number, LengthsFound> => {
  const after = new Map<number, LengthsFound>();
  for (let i = 0; i < form.length; i++) {
    const code = form.charCodeAt(i);
    const lengths = after.get(code) ?? noLengths(form);
    addTo(lengths, i + 1);
    after.set(code, lengths);
  }
  return after;
};

const addWhatTheCutTook = (text: string, form: string, foundAt: (at: number) => LengthsFound) => {
  for (let i = 0; i <= form.length - MIN_SUFFIX; i++) {
    if (i > 0) addTo(foundAt(0), i);
    for (const n of lengthsOfCutEscape(text, form.charCodeAt(i))) addTo(foundAt(n), i + 1);
  }
};

const holds = (text: string, form: string, truncated: boolean): boolean => {
  const after = lengthsAfterEach(form);
  const places = Array.from({ length: LONGEST_ESCAPE + 1 }, () => noLengths(form));
  const foundAt = (at: number) => places[at % places.length] ?? noLengths(form);
  if (truncated) addWhatTheCutTook(text, form, foundAt);
  let lastFound = truncated ? LONGEST_ESCAPE - 1 : -1;
  const first = form.charCodeAt(0);
  for (let at = 0; at <= text.length; at++) {
    const code = text.charCodeAt(at);
    if (at > lastFound && code !== first && code !== BACKSLASH) continue;
    const found = foundAt(at);
    if (isIn(found, form.length)) return true;
    addTo(found, 0);
    const read = (as: number, length: number) => {
      if (addLonger(found, after.get(as), foundAt(at + length))) lastFound = Math.max(lastFound, at + length);
    };
    read(code, 1);
    if (code === BACKSLASH) for (const escape of escapesAt(text, at)) read(escape.code, escape.length);
    found.fill(0);
  }
  return false;
};

/**
 * True if `text` must be withheld because it carries `form`, one form of a Credential or Access token, with any of its
 * characters written as a JSON escape (`\"`, `\\`, `\/` or `\u002f`): it contains `form`, or, when `text` lost its
 * beginning (`truncated`), it starts with a suffix of `form` of at least MIN_SUFFIX characters (the cut fell inside a
 * printed `form`). A character whose escape was cut counts as one of them. `text` is read once, however often it nearly
 * holds `form`: a file of 100 MB comes here whole.
 */
export const mustWithhold = (text: string, form: Redacted.Redacted<string>, truncated: boolean): boolean => {
  const value = Redacted.value(form);
  return text.includes(value) || ((truncated || text.includes("\\")) && holds(text, value, truncated));
};

const cutCharacterHolds = (bytes: Buffer, form: Redacted.Redacted<string>): boolean => {
  const length = cutCharacterLength(bytes);
  const value = Redacted.value(form);
  if (length === 0 || value.length < MIN_SUFFIX) return false;
  const endsAsCut = (character: string) => {
    const whole = Buffer.from(character, "utf8");
    return whole.length > length && whole.subarray(-length).equals(bytes.subarray(0, length));
  };
  const rest = bytes.subarray(length, length + value.length * LONGEST_ESCAPE).toString("utf8");
  return [...new Set(value)].some((character) => endsAsCut(character) && mustWithhold(character + rest, form, true));
};

const mayHoldInLatin1 = (bytes: Buffer, form: string): boolean =>
  (form.match(/[\u0080-\u00ff]/gu) ?? []).some((character) => bytes.includes(character.charCodeAt(0)));

/**
 * `mustWithhold` for bytes that a program or an API printed, before anything decodes them: they are read both as UTF-8
 * and as Latin-1. When they lost their beginning (`truncated`), they may start with a part of a character; if it can be
 * a part of one in `form`, it counts as that character.
 */
export const mustWithholdBytes = (bytes: Buffer, form: Redacted.Redacted<string>, truncated: boolean): boolean =>
  mustWithhold(bytes.toString("utf8"), form, truncated) ||
  (truncated && cutCharacterHolds(bytes, form)) ||
  (mayHoldInLatin1(bytes, Redacted.value(form)) && mustWithhold(bytes.toString("latin1"), form, truncated));

/** The error of a call whose result was withheld; it carries none of the result. */
export const WITHHELD_MESSAGE = "Output withheld: it contained a Credential or Access token used in this call.";
