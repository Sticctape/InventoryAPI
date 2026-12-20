// Free text from guests and staff is stored as plain text: trimmed, control and invisible
// formatting characters removed, whitespace collapsed, and capped by length (in characters, not
// UTF-16 units, so emoji are never cut in half). It is never interpreted as HTML: the site renders it as text.

// C0/C1 controls (incl. newlines and tabs), bidi overrides/isolates, zero-width spaces and BOM.
// U+200D (zero-width joiner) is kept: emoji sequences need it.
const STRIP = /[\u0000-\u001F\u007F-\u009F\u200B\u200C\u200E\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/g;

export function cleanText(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  const s = value.normalize('NFC').replace(STRIP, ' ').replace(/\s+/g, ' ').trim();
  const chars = Array.from(s);
  return chars.length > max ? chars.slice(0, max).join('').trim() : s;
}

// Same, but null when the result is empty.
export function cleanOptional(value: unknown, max: number): string | null {
  return cleanText(value, max) || null;
}
