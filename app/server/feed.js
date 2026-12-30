// YouTube still publishes one Atom feed per channel, no key, no account: fifteen newest
// entries, no pagination. That is the entire data source of this app.
import { decodeEntities } from './common.js';

export const FEED_URL = id => 'https://www.youtube.com/feeds/videos.xml?channel_id=' + encodeURIComponent(id);
// What each feed said last time, so the next check can be answered with 304 when the channel
// has not posted since: an unchanged channel is not parsed and its old entries are not sent on.
const feedTags = new Map();

// How many entries the feed carries. Getting all of them back is the only sign we can have that
// it stopped at its edge rather than running out.
export const FEED_EDGE = 15;

// YouTube titles arrive either entity-escaped or wrapped in CDATA, and a CDATA block must be
// unwrapped before entries are compared to anything.
function cleanTitle(raw) {
  const text = String(raw || '').trim();
  const cdata = /^<!\[CDATA\[([\s\S]*?)\]\]>$/.exec(text);
  return decodeEntities(cdata ? cdata[1] : text);
}

// A peek under a title is only ever the opening of the description, so the whole of it is not
// kept: the breaks become spaces and the rest is cut at a word. The feed carries a description
// that runs to thousands of characters, and none of that belongs in the library file.
export const DESC_PEEK = 240;
function cleanDesc(raw) {
  const flat = cleanTitle(raw).replace(/\s+/g, ' ').trim();
  if (flat.length <= DESC_PEEK) return flat;
  const cut = flat.slice(0, DESC_PEEK);
  const space = cut.lastIndexOf(' ');
  return (space > DESC_PEEK - 40 ? cut.slice(0, space) : cut).trim();
}

export function parseAtom(xml, channelId) {
  const videos = [];
  const parts = String(xml).split(/<entry>/).slice(1);
  for (const part of parts) {
    const body = part.split('</entry>')[0];
    const id = /<yt:videoId>([^<>\s]+)<\/yt:videoId>/.exec(body);
    if (!id) continue;
    const title = /<title>([\s\S]*?)<\/title>/.exec(body);
    const published = /<published>([^<]+)<\/published>/.exec(body);
    const desc = /<media:description>([\s\S]*?)<\/media:description>/.exec(body);
    const when = published ? new Date(published[1]) : null;
    videos.push({
      id: id[1].trim(),
      ch: channelId,
      title: cleanTitle(title ? title[1] : id[1]),
      desc: desc ? cleanDesc(desc[1]) : '',
      published: when && !Number.isNaN(when.getTime()) ? when.toISOString() : ''
    });
  }
  return videos;
}

// The feed names the channel as well as the videos, so a rename on YouTube can reach the roster
// without another import. The channel's title comes before the first entry; an entry's title is
// never mistaken for it.
export function parseFeedTitle(xml) {
  const head = String(xml).split('<entry>')[0];
  const found = /<title>([\s\S]*?)<\/title>/.exec(head);
  return found ? cleanTitle(found[1]) : '';
}

async function ask(channelId, { fetchImpl, timeout }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const prior = feedTags.get(channelId);
    const headers = { 'user-agent': 'YoutubeCurator/0.1 (personal subscriptions reader)' };
    if (prior && prior.etag) headers['if-none-match'] = prior.etag;
    if (prior && prior.modified) headers['if-modified-since'] = prior.modified;
    const res = await fetchImpl(FEED_URL(channelId), { signal: controller.signal, headers });
    // The feed answers 304 when the channel has not posted since the last check: its old
    // entries are already stored, so only the feed's change tag is looked at this time.
    if (res.status === 304 && prior) return { unchanged: true, title: prior.title || '' };
    // A feed refused by name will be refused again; one that failed on its own side might not.
    if (!res.ok) {
      return { error: 'the feed answered HTTP ' + res.status, retry: res.status >= 500 };
    }
    const xml = await res.text();
    const videos = parseAtom(xml, channelId);
    if (!videos.length) return { error: 'the feed had no entries' };
    const title = parseFeedTitle(xml);
    const tag = res.headers && typeof res.headers.get === 'function' ? res.headers : null;
    const etag = tag ? tag.get('etag') || '' : '';
    const modified = tag ? tag.get('last-modified') || '' : '';
    const kept = { etag: etag || (prior && prior.etag) || '', modified: modified || (prior && prior.modified) || '', title };
    if (kept.etag || kept.modified) feedTags.set(channelId, kept);
    else feedTags.delete(channelId);
    const dates = videos.map(v => Date.parse(v.published)).filter(Number.isFinite);
    return {
      videos,
      title,
      // At the edge means there may be older videos this app will never see.
      full: videos.length >= FEED_EDGE,
      oldest: dates.length ? Math.min(...dates) : 0,
      newest: dates.length ? Math.max(...dates) : 0
    };
  } catch (error) {
    const aborted = error && error.name === 'AbortError';
    return {
      error: aborted ? 'no answer in ' + Math.round(timeout / 1000) + 's' : 'could not be reached',
      retry: true
    };
  } finally {
    clearTimeout(timer);
  }
}

// One ask, and a second when the first was a timeout or a server error: a single slow moment
// should not cost a channel its videos until the next check. A refusal by name is not retried.
export async function fetchFeed(channelId, { fetchImpl = fetch, timeout = 8000 } = {}) {
  const first = await ask(channelId, { fetchImpl, timeout });
  if (first.videos || !first.retry) return first;
  return ask(channelId, { fetchImpl, timeout });
}

// Six at a time: enough that a hundred channels finish quickly, few enough that it looks like
// one person reading rather than a crawler.
export async function fetchAll(channels, options = {}) {
  const { fetchImpl = fetch, timeout = 8000, concurrency = 6, onProgress } = options;
  const results = [];
  const errors = [];
  const feeds = [];
  let answered = 0;
  for (let i = 0; i < channels.length; i += concurrency) {
    const batch = channels.slice(i, i + concurrency);
    const settled = await Promise.all(batch.map(ch =>
      fetchFeed(ch.id, { fetchImpl, timeout }).then(result => ({ ch, result }))));
    for (const { ch, result } of settled) {
      if (result.unchanged) {
        // The feed said nothing changed since the last check; it still answered.
      } else if (result.error) {
        errors.push({ ch: ch.id, message: result.error });
      } else {
        results.push(...result.videos);
        // What one channel answered, for the caller to read the edge of a feed from.
        feeds.push({
          ch: ch.id,
          title: result.title || '',
          full: result.full === true,
          oldest: result.oldest || 0
        });
      }
      // One count per channel as it lands, so a page can show how far the check has got.
      answered += 1;
      if (onProgress) onProgress(answered, channels.length);
    }
  }
  return { videos: results, errors, feeds };
}
