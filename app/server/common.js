// The few things the store, the roster parser, the feed reader and the stream resolver must
// agree on. One copy each, so an id is either valid everywhere or nowhere.

export const CHANNEL_ID = /^UC[A-Za-z0-9_-]{20,24}$/;
export const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

export const isVideoId = value => VIDEO_ID.test(String(value ?? ''));

// Order matters: `&amp;` goes last, or `&amp;lt;` would become `&lt;` and then `<` — a tag that
// was never in the file.
export function decodeEntities(text) {
  return String(text)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/gi, "'")
    .replace(/&amp;/g, '&');
}
