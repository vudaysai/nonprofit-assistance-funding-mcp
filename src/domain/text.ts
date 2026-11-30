import { AppError } from './errors.js';

/**
 * Characters never accepted in stored free text (purpose, note, reason):
 *  - C0 control characters and DEL (tab, LF and CR are allowed)
 *  - zero-width characters        U+200B-U+200F, U+2060-U+2064, U+FEFF
 *  - bidirectional overrides       U+202A-U+202E, U+2066-U+2069
 * The invisible ones can make text render differently to a person, or read
 * differently to a model, than what is actually stored ("Trojan Source").
 */
const UNSAFE_CHARS = '\\u0000-\\u0008\\u000B\\u000C\\u000E-\\u001F\\u007F\\u200B-\\u200F\\u202A-\\u202E\\u2060-\\u2064\\u2066-\\u2069\\uFEFF';

/** Whole-string pattern for input schemas (JSON Schema `pattern` compatible). */
export const SAFE_TEXT_PATTERN = new RegExp(`^[^${UNSAFE_CHARS}]*$`);
const UNSAFE_CHAR = new RegExp(`[${UNSAFE_CHARS}]`);

/**
 * Trims and validates free text. Enforced in the services as well as in the
 * MCP input schemas, so direct callers get the same protection.
 */
export function normalizeText(field: string, value: string, max: number): string {
  const text = value.trim();
  if (text.length < 1 || text.length > max) {
    throw new AppError('VALIDATION_ERROR', `${field} must be 1-${max} characters.`, { field });
  }
  if (UNSAFE_CHAR.test(text)) {
    throw new AppError('VALIDATION_ERROR', `${field} contains control or invisible formatting characters.`, { field });
  }
  return text;
}
