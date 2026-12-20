// Free text from guests and staff is stored as plain text: trimmed, control and invisible
// formatting characters removed, whitespace collapsed, and capped by length (in characters, not
// UTF-16 units, so emoji are never cut in half). It is never interpreted as HTML: the site renders it as text.

// C0/C1 controls (incl. newlines and tabs), soft hyphen, bidi marks/overrides/isolates (incl. the Arabic
// letter mark), zero-width spaces, invisible math operators, Hangul/Mongolian fillers that render blank,
// interlinear annotation controls, BOM and tag characters (U+E0000-U+E007F, outside the BMP: needs the
// u flag). U+200D (zero-width joiner) is kept: emoji sequences need it.
const STRIP = /[\u0000-\u001F\u007F-\u009F\u00AD\u061C\u115F\u1160\u180E\u200B\u200C\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\u3164\uFEFF\uFFA0\uFFF9-\uFFFB\u{E0000}-\u{E007F}]/gu;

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
