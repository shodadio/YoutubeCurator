// The few things the store, the roster parser, the feed reader and the stream resolver must
// agree on. One copy each, so an id is either valid everywhere or nowhere.

export const CHANNEL_ID = /^UC[A-Za-z0-9_-]{20,24}$/;
export const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

export const isVideoId = value => VIDEO_ID.test(String(value ?? ''));

// A reference that names no character is left exactly as it arrived.
function fromCodePoint(code, whole) {
  const scalar = code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff);
  return scalar ? String.fromCodePoint(code) : whole;
}

// Order matters: `&amp;` goes last, or `&amp;lt;` would become `&lt;` and then `<` — a tag that
// was never in the file. Numeric references go first for the same reason: `&amp;#39;` is the text
// "&#39;", not an apostrophe. Titles use them for the curly quotes and dashes a keyboard did not
// type, so leaving them encoded puts `&#8217;` in the middle of a sentence.
export function decodeEntities(text) {
  return String(text)
    .replace(/&#x([0-9a-f]+);/gi, (whole, hex) => fromCodePoint(parseInt(hex, 16), whole))
    .replace(/&#([0-9]+);/g, (whole, digits) => fromCodePoint(parseInt(digits, 10), whole))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');
}
