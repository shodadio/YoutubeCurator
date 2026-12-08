// YouTube still publishes one Atom feed per channel, no key, no account: fifteen newest
// entries, no pagination. That is the entire data source of this app.
import { decodeEntities } from './common.js';

export const FEED_URL = id => 'https://www.youtube.com/feeds/videos.xml?channel_id=' + encodeURIComponent(id);

// YouTube titles arrive either entity-escaped or wrapped in CDATA, and a CDATA block must be
// unwrapped before entries are compared to anything.
function cleanTitle(raw) {
  const text = String(raw || '').trim();
  const cdata = /^<!\[CDATA\[([\s\S]*?)\]\]>$/.exec(text);
  return decodeEntities(cdata ? cdata[1] : text);
}

export function parseAtom(xml, channelId) {
  const videos = [];
  const parts = String(xml).split(/<entry>/).slice(1);
  for (const part of parts) {
    const body = part.split('</entry>')[0];
    const id = /<yt:videoId>([^<\s]+)<\/yt:videoId>/.exec(body);
    if (!id) continue;
    const title = /<title>([\s\S]*?)<\/title>/.exec(body);
    const published = /<published>([^<]+)<\/published>/.exec(body);
    const when = published ? new Date(published[1]) : null;
    videos.push({
      id: id[1].trim(),
      ch: channelId,
      title: cleanTitle(title ? title[1] : id[1]),
      published: when && !Number.isNaN(when.getTime()) ? when.toISOString() : ''
    });
  }
  return videos;
}

// One request per channel, nothing in the background. A failure is reported for that channel
// and the rest of the roster carries on.
export async function fetchFeed(channelId, { fetchImpl = fetch, timeout = 8000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const res = await fetchImpl(FEED_URL(channelId), {
      signal: controller.signal,
      headers: { 'user-agent': 'YoutubeCurator/0.1 (personal subscriptions reader)' }
    });
    if (!res.ok) return { error: 'the feed answered HTTP ' + res.status };
    const xml = await res.text();
    const videos = parseAtom(xml, channelId);
    if (!videos.length) return { error: 'the feed had no entries' };
    return { videos };
  } catch (error) {
    const aborted = error && error.name === 'AbortError';
    return { error: aborted ? 'no answer in ' + Math.round(timeout / 1000) + 's' : 'could not be reached' };
  } finally {
    clearTimeout(timer);
  }
}

// Six at a time: enough that a hundred channels finish quickly, few enough that it looks like
// one person reading rather than a crawler.
export async function fetchAll(channels, options = {}) {
  const { fetchImpl = fetch, timeout = 8000, concurrency = 6, onProgress } = options;
  const results = [];
  const errors = [];
  let answered = 0;
  for (let i = 0; i < channels.length; i += concurrency) {
    const batch = channels.slice(i, i + concurrency);
    const settled = await Promise.all(batch.map(ch =>
      fetchFeed(ch.id, { fetchImpl, timeout }).then(result => ({ ch, result }))));
    for (const { ch, result } of settled) {
      if (result.error) errors.push({ ch: ch.id, message: result.error });
      else results.push(...result.videos);
      // One count per channel as it lands, so a page can show how far the check has got.
      answered += 1;
      if (onProgress) onProgress(answered, channels.length);
    }
  }
  return { videos: results, errors };
}
