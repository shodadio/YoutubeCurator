import test from 'node:test';
import assert from 'node:assert/strict';
import { parseAtom, fetchFeed, fetchAll } from '../server/feed.js';

const A = 'UCXuqSBlHAE6Xw-yeJA0Tunw';
const B = 'UCBJycsmduvYEL83R_U4JriQ';

const FEED = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015">
  <entry>
    <id>yt:video:aaaaaaaaaaa</id>
    <yt:videoId>aaaaaaaaaaa</yt:videoId>
    <title>Fans &amp; filters</title>
    <published>2026-12-05T18:00:00+00:00</published>
  </entry>
  <entry>
    <yt:videoId>bbbbbbbbbbb</yt:videoId>
    <title><![CDATA[Two, with a comma]]></title>
    <published>2026-12-04T09:00:00+00:00</published>
  </entry>
</feed>`;

test('parses entries, decodes entities and keeps the date', () => {
  const videos = parseAtom(FEED, A);
  assert.equal(videos.length, 2);
  assert.equal(videos[0].id, 'aaaaaaaaaaa');
  assert.equal(videos[0].title, 'Fans & filters');
  assert.equal(videos[0].ch, A);
  assert.equal(videos[0].published, '2026-12-05T18:00:00.000Z');
  assert.equal(videos[1].title, 'Two, with a comma');
});

test('numeric character references become the characters they name', () => {
  const xml = '<feed><entry><yt:videoId>ccccccccccc</yt:videoId>' +
    '<title>Tom&#8217;s &#x26; Jerry &#x1F600;</title>' +
    '<published>2026-12-05T18:00:00Z</published></entry></feed>';
  assert.equal(parseAtom(xml, A)[0].title, 'Tom\u2019s & Jerry \u{1F600}');

  // A reference that names no character stays as written, rather than becoming a control byte.
  const broken = '<feed><entry><yt:videoId>ddddddddddd</yt:videoId>' +
    '<title>&#0; &#x110000;</title></entry></feed>';
  assert.equal(parseAtom(broken, A)[0].title, '&#0; &#x110000;');
});

test('an entry without a video id is skipped, not half-parsed', () => {
  const xml = '<feed><entry><title>No id here</title></entry></feed>';
  assert.deepEqual(parseAtom(xml, A), []);
});

// A peek under a title is the opening of the description, one line, and never all of it.
test('the description is kept as one brief line under the title', () => {
  const xml = '<feed><entry><yt:videoId>eeeeeeeeeee</yt:videoId>' +
    '<title>Widgets</title>' +
    '<media:group><media:description><![CDATA[First line\n\nSecond line &amp; more]]></media:description></media:group>' +
    '<published>2026-12-05T18:00:00Z</published></entry></feed>';
  assert.equal(parseAtom(xml, A)[0].desc, 'First line Second line & more');

  // A description long enough to fill a screen keeps only its opening, cut between words.
  const cut = parseAtom('<feed><entry><yt:videoId>fffffffffff</yt:videoId>' +
    '<media:description>' + 'word '.repeat(120) + '</media:description></entry></feed>', A)[0];
  assert.ok(cut.desc.length <= 240, 'the peek is capped');
  assert.equal(/word$/.test(cut.desc), true, 'and cut between words');
});

test('a feed with nothing in it is an error, not "no videos"', async () => {
  const result = await fetchFeed(A, { fetchImpl: async () => ({ ok: true, text: async () => '<feed></feed>' }) });
  assert.match(result.error, /no entries/);
});

test('an HTTP failure is reported per channel', async () => {
  const result = await fetchFeed(A, { fetchImpl: async () => ({ ok: false, status: 404, text: async () => '' }) });
  assert.match(result.error, /HTTP 404/);
});

test('a thrown fetch is reported, not thrown onward', async () => {
  const result = await fetchFeed(A, { fetchImpl: async () => { throw new TypeError('offline'); } });
  assert.match(result.error, /could not be reached/);
});

test('the whole roster is checked, and one bad channel does not hide the rest', async () => {
  const fetchImpl = async url => {
    if (url.includes(B)) return { ok: false, status: 500, text: async () => '' };
    return { ok: true, text: async () => FEED };
  };
  const { videos, errors } = await fetchAll([{ id: A }, { id: B }], { fetchImpl });
  assert.equal(videos.length, 2);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].ch, B);
});

test('a channel that has not posted since the last check is asked with its change tag', async () => {
  const C = 'UCVvR9kKs6l1Q2mK9s1GfJ0A';
  const first = await fetchFeed(C, {
    fetchImpl: async () => ({
      ok: true,
      headers: { get: name => (name === 'etag' ? '"feed-1"' : '') },
      text: async () => FEED
    })
  });
  assert.equal(first.videos.length, 2);

  let asked = null;
  const second = await fetchFeed(C, {
    fetchImpl: async (url, options) => {
      asked = options.headers['if-none-match'];
      return { ok: false, status: 304, text: async () => '' };
    }
  });
  assert.equal(asked, '"feed-1"');
  assert.equal(second.unchanged, true);
  assert.equal(second.error, undefined);

  const seen = [];
  const whole = await fetchAll([{ id: C }], {
    fetchImpl: async (url, options) => {
      asked = options.headers['if-none-match'];
      return { ok: false, status: 304, text: async () => '' };
    },
    onProgress: (done, total) => seen.push(done + '/' + total)
  });
  assert.equal(asked, '"feed-1"');
  assert.equal(whole.videos.length, 0);
  assert.equal(whole.errors.length, 0);
  assert.deepEqual(seen, ['1/1'], 'an unchanged channel still counts as answered');
});

// The page shows a bar, so the check says how far it has got: one count per channel answered,
// whether that channel brought videos or an error.
test('the check reports each channel as it answers', async () => {
  const seen = [];
  const fetchImpl = async url => (url.includes(B)
    ? { ok: false, status: 500, text: async () => '' }
    : { ok: true, text: async () => FEED });

  const { videos } = await fetchAll([{ id: A }, { id: B }], {
    fetchImpl,
    onProgress: (done, total) => seen.push(done + '/' + total)
  });

  assert.deepEqual(seen, ['1/2', '2/2'], 'a failed channel still counts as answered');
  assert.equal(videos.length, 2);
});
