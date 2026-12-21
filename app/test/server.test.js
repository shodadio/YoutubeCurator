import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createApp } from '../server/app.js';

const A = 'UCXuqSBlHAE6Xw-yeJA0Tunw';
const B = 'UCBJycsmduvYEL83R_U4JriQ';
const CSV = 'Channel Id,Channel Url,Channel Title\n' +
  `${A},http://www.youtube.com/channel/${A},Linus Tech Tips\n` +
  `${B},http://www.youtube.com/channel/${B},MKBHD\n`;

function feedFor(channelId) {
  const videoId = channelId === A ? 'aaaaaaaaaaa' : 'bbbbbbbbbbb';
  return `<?xml version="1.0"?><feed xmlns:yt="http://www.youtube.com/xml/schemas/2015">
    <entry><yt:videoId>${videoId}</yt:videoId><title>Something new</title>
    <published>2026-12-05T18:00:00+00:00</published></entry></feed>`;
}

async function start(t, options = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quiet-http-'));
  const app = createApp(Object.assign({
    dataDir,
    hasYtdlp: async () => false,
    fetchImpl: async url => {
      const id = /channel_id=([A-Za-z0-9_-]+)/.exec(url)[1];
      return { ok: true, text: async () => feedFor(id) };
    }
  }, options));
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    return new Promise(resolve => server.close(resolve));
  });
  return { base: 'http://127.0.0.1:' + server.address().port, dataDir };
}

const post = (base, route, body) => fetch(base + route, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body || {})
});

test('the app starts empty and says whether yt-dlp exists', async t => {
  const { base } = await start(t);
  const res = await fetch(base + '/api/state');
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body.data.channels, []);
  assert.equal(body.meta.ytdlp, false);
  assert.equal(body.data.settings.refreshOnOpen, true);
});

test('a roster is imported and replaces the previous one', async t => {
  const { base } = await start(t);
  const first = await (await post(base, '/api/roster', { text: CSV, filename: 'subscriptions.csv' })).json();
  assert.equal(first.report.channels, 2);
  assert.equal(first.report.format, 'csv');

  const second = await (await post(base, '/api/roster', {
    text: `Channel Id,Channel Url,Channel Title\n${A},,Only one\n`, filename: 'again.csv'
  })).json();
  assert.equal(second.data.channels.length, 1);
});

test('a file with no channel ids is refused with a reason', async t => {
  const { base } = await start(t);
  const res = await post(base, '/api/roster', { text: 'nothing here', filename: 'x.csv' });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /no channel ids/);
});

test('checking fetches each channel once and keeps watched marks', async t => {
  const { base } = await start(t);
  const roster = await (await post(base, '/api/roster', { text: CSV })).json();
  assert.equal(roster.data.channels.length, 2);

  const first = await (await post(base, '/api/refresh')).json();
  assert.equal(first.report.added, 2);
  assert.equal(first.report.checked, 2);
  assert.equal(first.data.videos.length, 2);

  const videoId = first.data.videos[0].id;
  await post(base, '/api/watched', { id: videoId, watched: true });

  const second = await (await post(base, '/api/refresh')).json();
  assert.equal(second.report.added, 0);
  assert.equal(second.data.videos.find(v => v.id === videoId).watched, true);
});

test('a channel that fails is reported and the rest still arrive', async t => {
  const { base } = await start(t, {
    fetchImpl: async url => {
      const id = /channel_id=([A-Za-z0-9_-]+)/.exec(url)[1];
      if (id === B) return { ok: false, status: 500, text: async () => '' };
      return { ok: true, text: async () => feedFor(id) };
    }
  });
  await post(base, '/api/roster', { text: CSV });
  const body = await (await post(base, '/api/refresh')).json();
  assert.equal(body.report.errors.length, 1);
  assert.equal(body.report.errors[0].ch, B);
  assert.equal(body.data.videos.length, 1);
  assert.equal(body.data.meta.feedErrors.length, 1);
});

test('settings are validated, not taken on trust', async t => {
  const { base } = await start(t);
  const body = await (await post(base, '/api/settings', { player: 'vimeo', hideWatched: false })).json();
  assert.equal(body.data.settings.player, 'youtube');
  assert.equal(body.data.settings.hideWatched, false);

  const next = await (await post(base, '/api/settings', { player: 'piped' })).json();
  assert.equal(next.data.settings.player, 'piped');

  // Auto-roll is a boolean or it falls back to its default: "yes please" must not become truthy.
  const rolled = await (await post(base, '/api/settings', { autoRoll: true })).json();
  assert.equal(rolled.data.settings.autoRoll, true);
  const ignored = await (await post(base, '/api/settings', { autoRoll: 'yes please' })).json();
  assert.equal(ignored.data.settings.autoRoll, false);

  const postersOff = await (await post(base, '/api/settings', { posters: false })).json();
  assert.equal(postersOff.data.settings.posters, false);
  // A junk value falls back to the default, which is on: a picture is asked for unless turned off.
  const postersJunk = await (await post(base, '/api/settings', { posters: 'no pictures' })).json();
  assert.equal(postersJunk.data.settings.posters, true);
});

test('export then import restores, and reset clears', async t => {
  const { base } = await start(t);
  await post(base, '/api/roster', { text: CSV });
  await post(base, '/api/refresh');

  const exported = await (await fetch(base + '/api/export')).text();
  const envelope = JSON.parse(exported);
  assert.equal(envelope.app, 'youtubecurator');
  assert.equal(envelope.data.channels.length, 2);

  await post(base, '/api/reset');
  const empty = await (await fetch(base + '/api/state')).json();
  assert.equal(empty.data.channels.length, 0);

  const restored = await (await post(base, '/api/import', { text: exported })).json();
  assert.equal(restored.data.channels.length, 2);
  assert.equal(restored.data.videos.length, 2);

  const refused = await post(base, '/api/import', { text: '{"app":"other"}' });
  assert.equal(refused.status, 400);
});

test('the local stream is refused honestly without yt-dlp', async t => {
  const { base } = await start(t);
  const res = await fetch(base + '/api/stream?id=aaaaaaaaaaa');
  assert.equal(res.status, 501);
  assert.match((await res.json()).error, /yt-dlp is not installed/);
});

test('the local stream resolves when yt-dlp is there', async t => {
  const { base } = await start(t, {
    hasYtdlp: async () => true,
    stream: async () => ({ url: 'https://example.test/stream.mp4' })
  });
  const body = await (await fetch(base + '/api/stream?id=aaaaaaaaaaa')).json();
  assert.equal(body.url, 'https://example.test/stream.mp4');
});

test('static files are served and nothing outside public is', async t => {
  const { base } = await start(t);
  const page = await fetch(base + '/');
  assert.equal(page.status, 200);
  assert.match(await page.text(), /YoutubeCurator/);

  assert.equal((await fetch(base + '/app.css')).status, 200);

  const icon = await fetch(base + '/icon-32.png');
  assert.equal(icon.status, 200);
  assert.equal(icon.headers.get('content-type'), 'image/png');

  assert.equal((await fetch(base + '/%2e%2e/package.json')).status, 404);
  assert.equal((await fetch(base + '/api/nope')).status, 404);
});

test('a bad JSON body is a 400, not a crash', async t => {
  const { base } = await start(t);
  const res = await fetch(base + '/api/settings', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{oops'
  });
  assert.equal(res.status, 400);
});

// ---- a careless or hostile client ----

test('a POST without the JSON content type is refused, so another site cannot reset it', async t => {
  const { base } = await start(t);
  await post(base, '/api/roster', { text: CSV });

  const res = await fetch(base + '/api/reset', { method: 'POST' });
  assert.equal(res.status, 415);

  const state = await (await fetch(base + '/api/state')).json();
  assert.equal(state.data.channels.length, 2);
});

// A request must arrive under a name the server was told to answer to. Another site can point a
// hostname it controls at this machine; without the check, the library is that site's to read.
function request(base, route, { method = 'GET', headers = {}, body = '' } = {}) {
  const url = new URL(base + route);
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: url.hostname,
      port: url.port,
      path: url.pathname + url.search,
      method,
      headers
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        body: Buffer.concat(chunks).toString('utf8')
      }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

test('a request under a name the server was not given is refused', async t => {
  const { base } = await start(t);
  const port = new URL(base).port;

  assert.equal((await request(base, '/api/state')).status, 200);
  assert.equal((await request(base, '/api/state', { headers: { host: 'localhost:' + port } })).status, 200);

  const borrowed = await request(base, '/api/state', { headers: { host: 'reader.example:' + port } });
  assert.equal(borrowed.status, 403);
  assert.match(JSON.parse(borrowed.body).error, /answers only to/);

  // Nothing is served under a name it does not answer to, not even the page.
  assert.equal((await request(base, '/app.css', { headers: { host: 'reader.example:' + port } })).status, 403);
});

test('a name the operator added is answered to', async t => {
  const { base } = await start(t, { hosts: ['Reader.Local'] });
  const port = new URL(base).port;
  assert.equal((await request(base, '/api/state', { headers: { host: 'reader.local:' + port } })).status, 200);
});

// A server behind an operator's own proxy (a platform's) is answered under a name the build
// could not have written down, so a lone `*` names every host at once.
test('the star names every host, and the borrowed-name check steps aside', async t => {
  const { base } = await start(t, { hosts: ['*'] });
  const port = new URL(base).port;
  assert.equal((await request(base, '/api/state', { headers: { host: 'reader.example:' + port } })).status, 200);
  assert.equal((await request(base, '/app.css', { headers: { host: 'reader.example:' + port } })).status, 200);
});

test('a write from another site is refused, and changes nothing', async t => {
  const { base } = await start(t);
  await post(base, '/api/roster', { text: CSV });

  const elsewhere = await request(base, '/api/reset', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://reader.example' }
  });
  assert.equal(elsewhere.status, 403);

  // A borrowed hostname makes the page and this server the same origin on paper; the browser still
  // says where the request came from.
  const borrowed = await request(base, '/api/reset', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' }
  });
  assert.equal(borrowed.status, 403);

  const state = await (await fetch(base + '/api/state')).json();
  assert.equal(state.data.channels.length, 2, 'the library is untouched');
});

// Behind a proxy the server is addressed by a name the page was never served under, so Origin
// and Host disagree while the request is still the page's own. The browser's own
// sec-fetch-site answer is what vouches for it, and a client that is not a browser had no one
// to fool by writing it by hand.
test('a same-origin write is taken even when the proxy renamed the host', async t => {
  // A server behind a proxy is started with a lone `*` for its hosts — the Dockerfile does that —
  // because the proxy answers under a name the build cannot know. Without it the host check refuses
  // the request before the origin check this test is about is ever reached.
  const { base } = await start(t, { hosts: ['*'] });
  await post(base, '/api/roster', { text: CSV });
  const port = new URL(base).port;

  const proxied = await request(base, '/api/settings', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      host: 'internal-gateway:' + port,
      origin: 'https://youtubecurator.example',
      'sec-fetch-site': 'same-origin'
    },
    body: JSON.stringify({ autoRoll: true })
  });
  assert.equal(proxied.status, 200);

  // The same disagreement without the browser's word for it is still refused.
  const unwitnessed = await request(base, '/api/settings', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      host: 'internal-gateway:' + port,
      origin: 'https://reader.example'
    },
    body: JSON.stringify({ autoRoll: false })
  });
  assert.equal(unwitnessed.status, 403);

  const state = await (await fetch(base + '/api/state')).json();
  assert.equal(state.data.settings.autoRoll, true, 'the proxied write landed');
});

test('a write from the app itself still lands', async t => {
  const { base } = await start(t);
  await post(base, '/api/roster', { text: CSV });

  const sameSite = await request(base, '/api/settings', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base, 'sec-fetch-site': 'same-origin' }
  });
  assert.equal(sameSite.status, 200);
  assert.equal(JSON.parse(sameSite.body).data.channels.length, 2);
});

test('a JSON body that is not an object is a 400, not a crash', async t => {
  const { base } = await start(t);
  for (const body of ['null', '[]', '"text"', '7']) {
    const res = await fetch(base + '/api/roster', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body
    });
    assert.equal(res.status, 400, 'body ' + body);
  }
  assert.equal((await fetch(base + '/api/state')).status, 200);
});

test('a malformed path is a 400, not a 500', async t => {
  const { base } = await start(t);
  assert.equal((await fetch(base + '/%E0%A4%A')).status, 400);
  assert.equal((await fetch(base + '/%00')).status, 400);
});

test('marking everything watched needs a list of ids', async t => {
  const { base } = await start(t);
  await post(base, '/api/roster', { text: CSV });
  await post(base, '/api/refresh');

  const res = await post(base, '/api/watched-all', { ids: 'everything' });
  assert.equal(res.status, 400);

  const state = await (await fetch(base + '/api/state')).json();
  assert.equal(state.data.videos.filter(v => v.watched).length, 0);
});

test('two checks at once ask each channel once', async t => {
  let calls = 0;
  const { base } = await start(t, {
    fetchImpl: async url => {
      calls += 1;
      // Slow enough that the second request arrives while the first is still out.
      await new Promise(resolve => setTimeout(resolve, 40));
      const id = /channel_id=([A-Za-z0-9_-]+)/.exec(url)[1];
      return { ok: true, text: async () => feedFor(id) };
    }
  });
  await post(base, '/api/roster', { text: CSV });

  const [a, b] = await Promise.all([post(base, '/api/refresh'), post(base, '/api/refresh')]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.equal(calls, 2);
});

test('a watched mark made while a check is out survives it', async t => {
  let unblock;
  const gate = new Promise(resolve => { unblock = resolve; });
  let hold = false;
  const { base } = await start(t, {
    fetchImpl: async url => {
      const id = /channel_id=([A-Za-z0-9_-]+)/.exec(url)[1];
      if (hold) await gate;
      return { ok: true, text: async () => feedFor(id) };
    }
  });
  await post(base, '/api/roster', { text: CSV });
  const first = await (await post(base, '/api/refresh')).json();
  const videoId = first.data.videos[0].id;

  hold = true;
  const inFlight = post(base, '/api/refresh');
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal((await post(base, '/api/watched', { id: videoId, watched: true })).status, 200);
  unblock();

  const after = await (await inFlight).json();
  assert.equal(after.data.videos.find(v => v.id === videoId).watched, true);
});

test('a stream is only resolved for a real video id', async t => {
  let asked = 0;
  const { base } = await start(t, {
    hasYtdlp: async () => true,
    stream: async () => { asked += 1; return { url: 'https://example.test/x.mp4' }; }
  });
  assert.equal((await fetch(base + '/api/stream?id=--version')).status, 400);
  assert.equal((await fetch(base + '/api/stream')).status, 400);
  assert.equal(asked, 0);
  assert.equal((await fetch(base + '/api/stream?id=aaaaaaaaaaa')).status, 200);
  assert.equal(asked, 1);
});

test('asking twice for the same stream shares one yt-dlp run', async t => {
  let asked = 0;
  const { base } = await start(t, {
    hasYtdlp: async () => true,
    stream: async () => {
      asked += 1;
      await new Promise(resolve => setTimeout(resolve, 30));
      return { url: 'https://example.test/x.mp4' };
    }
  });
  const both = await Promise.all([
    fetch(base + '/api/stream?id=aaaaaaaaaaa'),
    fetch(base + '/api/stream?id=aaaaaaaaaaa')
  ]);
  assert.deepEqual(both.map(res => res.status), [200, 200]);
  assert.equal(asked, 1);
});

test('a roster past the cap is refused, with the number', async t => {
  const { base } = await start(t);
  const rows = ['Channel Id,Channel Url,Channel Title'];
  for (let i = 0; i < 5001; i += 1) rows.push('UC' + String(i).padStart(22, '0') + ',,Channel ' + i);

  const res = await post(base, '/api/roster', { text: rows.join('\n') });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /5001.*5000/);
});

test('an enormous body is refused rather than buffered', async t => {
  const { base } = await start(t);
  const res = await fetch(base + '/api/roster', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'x'.repeat(5 * 1024 * 1024) })
  });
  assert.equal(res.status, 413);
});

test('a video is saved, survives a check, and travels in a backup', async t => {
  const { base } = await start(t);
  await post(base, '/api/roster', { text: CSV });
  const first = await (await post(base, '/api/refresh')).json();
  const id = first.data.videos[0].id;

  const saved = await (await post(base, '/api/saved', { id, saved: true })).json();
  assert.equal(saved.data.videos.find(v => v.id === id).saved, true);

  const checked = await (await post(base, '/api/refresh')).json();
  assert.equal(checked.data.videos.find(v => v.id === id).saved, true);

  const exported = JSON.parse(await (await fetch(base + '/api/export')).text());
  assert.equal(exported.data.videos.find(v => v.id === id).saved, true);

  const off = await (await post(base, '/api/saved', { id, saved: false })).json();
  assert.equal(off.data.videos.find(v => v.id === id).saved, false);

  assert.equal((await post(base, '/api/saved', { id: 'zzzzzzzzzzz', saved: true })).status, 404);
});

test('saved videos and watched marks come back when the library is gone', async t => {
  const { base, dataDir } = await start(t);
  await post(base, '/api/roster', { text: CSV });
  const first = await (await post(base, '/api/refresh')).json();
  const id = first.data.videos[0].id;
  const other = first.data.videos[1].id;

  // What the page keeps: one video it still has the whole record of, one it only knows the id of,
  // and a watched mark. An id no library holds is not a video and is dropped.
  const lost = { id: 'ccccccccccc', ch: B, title: 'Saved before the file was lost', published: '2026-11-01T10:00:00.000Z' };
  const back = await (await post(base, '/api/marks/restore', {
    saved: [lost, { id: other }, { id: 'not an id' }],
    watched: [{ id, watchedAt: '2026-11-02T09:00:00.000Z' }, { id: 'zzzzzzzzzzz' }]
  })).json();

  assert.equal(back.report.saved, 2);
  assert.equal(back.report.watched, 1);
  const kept = back.data.videos.find(v => v.id === lost.id);
  assert.equal(kept.saved, true, 'a saved video older than the feed is put back whole');
  assert.equal(kept.title, 'Saved before the file was lost');
  assert.equal(back.data.videos.find(v => v.id === id).watched, true);
  assert.equal(back.data.videos.find(v => v.id === id).watchedAt, '2026-11-02T09:00:00.000Z');
  assert.equal(back.data.videos.length, 3, 'the bad record is not in the library');

  // It is on disk: the next start reads the same marks.
  const stored = JSON.parse(fs.readFileSync(path.join(dataDir, 'youtubecurator.json'), 'utf8'));
  assert.equal(stored.videos.filter(v => v.saved).length, 2);

  const nothing = await (await post(base, '/api/marks/restore', {})).json();
  assert.deepEqual(nothing.report, { saved: 0, watched: 0 });
});

test('a playhead is kept, clamped, and refused for a video that is not in the store', async t => {
  const { base } = await start(t);
  await post(base, '/api/roster', { text: CSV });
  const first = await (await post(base, '/api/refresh')).json();
  const id = first.data.videos[0].id;

  const kept = await (await post(base, '/api/position', { id, seconds: 311.6 })).json();
  assert.equal(kept.resume, 312);

  const exported = JSON.parse(await (await fetch(base + '/api/export')).text());
  assert.equal(exported.data.videos.find(v => v.id === id).resume, 312);

  const cleared = await (await post(base, '/api/position', { id, seconds: 0 })).json();
  assert.equal(cleared.resume, 0);

  const clamped = await (await post(base, '/api/position', { id, seconds: 1e9 })).json();
  assert.equal(clamped.resume, 86400);

  assert.equal((await post(base, '/api/position', { id: 'zzzzzzzzzzz', seconds: 5 })).status, 404);

  // A malformed playhead is refused, not read as "start over": it must not wipe the bookmark.
  assert.equal((await post(base, '/api/position', { id, seconds: '312' })).status, 400);
  assert.equal((await post(base, '/api/position', { id })).status, 400);
  assert.equal((await post(base, '/api/position', { id })).status === 400, true);
});

test('marking a video watched clears its bookmark', async t => {
  const { base } = await start(t);
  await post(base, '/api/roster', { text: CSV });
  const first = await (await post(base, '/api/refresh')).json();
  const id = first.data.videos[0].id;

  await post(base, '/api/position', { id, seconds: 150 });
  const after = await (await post(base, '/api/watched', { id, watched: true })).json();
  assert.equal(after.data.videos.find(v => v.id === id).resume, 0);
});

test('the day\u2019s copy is offered in settings and can be put back', async t => {
  const { base } = await start(t);

  // Nothing written yet, so there is nothing to offer.
  const empty = await (await fetch(base + '/api/state')).json();
  assert.equal(empty.meta.snapshot, null);
  assert.equal((await post(base, '/api/snapshots/restore', {})).status, 400);

  await post(base, '/api/roster', { text: CSV });
  // The second write is the one that finds a library on disk to copy first.
  await post(base, '/api/roster', { text: CSV });

  const withCopy = await (await fetch(base + '/api/state')).json();
  assert.match(withCopy.meta.snapshot.name, /^youtubecurator-\d{4}-\d{2}-\d{2}\.json$/);
  assert.equal(withCopy.meta.snapshot.channels, 2);

  // Lose the roster, then bring the copy back.
  await post(base, '/api/reset', {});
  assert.equal((await (await fetch(base + '/api/state')).json()).data.channels.length, 0);

  const back = await (await post(base, '/api/snapshots/restore', {})).json();
  assert.equal(back.data.channels.length, 2, 'the roster from the start of the day is back');
  assert.match(back.restoredFrom, /^youtubecurator-\d{4}-\d{2}-\d{2}\.json$/);
});

// The page watching the startup check reads it as lines: one per channel answered, then the same
// library the plain request returns. Still one request, sent once.
test('a check can be watched channel by channel', async t => {
  const { base } = await start(t);
  await post(base, '/api/roster', { text: CSV });

  const res = await fetch(base + '/api/refresh', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/x-ndjson' },
    body: '{}'
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type').split(';')[0], 'application/x-ndjson');

  const lines = (await res.text()).trim().split('\n').map(line => JSON.parse(line));
  const progress = lines.filter(line => line.progress).map(line => line.progress);
  assert.deepEqual(progress.map(p => p.done), [1, 2], 'one line as each channel answers');
  assert.deepEqual(progress[progress.length - 1], { done: 2, total: 2 });

  const last = lines[lines.length - 1];
  assert.equal(last.report.checked, 2);
  assert.equal(last.report.added, 2);
  assert.equal(last.data.videos.length, 2, 'the finished library comes with the last line');
});

// A folder left under the old name must not read as "no copy": the copy is offered, and Settings
// says why the folder stayed where it was.
test('a daily copy that cannot be moved is still offered, and says why', async t => {
  const { base, dataDir } = await start(t);
  const older = path.join(dataDir, 'quiet-backups');
  fs.mkdirSync(older, { recursive: true });
  fs.writeFileSync(path.join(older, 'quiet-2026-11-09.json'), JSON.stringify({
    channels: [{ id: A, name: 'Kept Channel' }], videos: []
  }));
  t.mock.method(fs, 'renameSync', () => {
    throw Object.assign(new Error('EACCES: permission denied, rename'), { code: 'EACCES' });
  });

  const state = await (await fetch(base + '/api/state')).json();
  assert.equal(state.meta.snapshot.name, 'quiet-2026-11-09.json');
  assert.equal(state.meta.snapshot.channels, 1);
  assert.match(state.meta.storeError, /could not be moved/);
  assert.match(state.meta.storeError, /permission denied/);
  assert.equal(fs.existsSync(older), true, 'the folder is left where it was');
});

// ---- the reader's follow-ups ----

const day = n => new Date(Date.UTC(2026, 0, n)).toISOString();

// A feed with exactly the dates asked for: fifteen of them is the edge of what YouTube sends.
function feedWith(channelId, dates) {
  const prefix = channelId === A ? 'a' : 'b';
  const entries = dates.map((iso, i) =>
    '<entry><yt:videoId>' + prefix + String(i).padStart(10, '0') + '</yt:videoId>' +
    '<title>Video ' + i + '</title><published>' + iso + '</published></entry>').join('');
  return '<?xml version="1.0"?><feed xmlns:yt="http://www.youtube.com/xml/schemas/2015">' +
    '<title>' + (channelId === A ? 'Linus Tech Tips' : 'MKBHD') + '</title>' + entries + '</feed>';
}

const oneChannel = 'Channel Id,Channel Url,Channel Title\n' + A + ',,Linus Tech Tips\n';

test('marking everything watched can be taken back, bookmarks and all', async t => {
  const { base } = await start(t);
  await post(base, '/api/roster', { text: CSV });
  const first = await (await post(base, '/api/refresh')).json();
  const id = first.data.videos[0].id;
  await post(base, '/api/position', { id, seconds: 150 });

  const marked = await (await post(base, '/api/watched-all', { ids: first.data.videos.map(v => v.id) })).json();
  assert.equal(marked.data.videos.every(v => v.watched), true);
  assert.equal(marked.data.videos.find(v => v.id === id).resume, 0, 'a watched mark drops the bookmark');
  assert.equal(marked.changed.length, 2, 'what it was before, for the undo');

  const back = await (await post(base, '/api/watched-restore', { marks: marked.changed })).json();
  assert.equal(back.data.videos.every(v => !v.watched), true);
  assert.equal(back.data.videos.find(v => v.id === id).resume, 150, 'the bookmark came back too');
});

test('a watched mark carries the day it was made', async t => {
  const { base } = await start(t);
  await post(base, '/api/roster', { text: CSV });
  const first = await (await post(base, '/api/refresh')).json();
  const id = first.data.videos[0].id;

  const on = await (await post(base, '/api/watched', { id, watched: true })).json();
  assert.match(on.data.videos.find(v => v.id === id).watchedAt, /^\d{4}-\d{2}-\d{2}T/);

  const off = await (await post(base, '/api/watched', { id, watched: false })).json();
  assert.equal(off.data.videos.find(v => v.id === id).watchedAt, '');
});

// A bookmark is written far more often than anything else; it must not cost a rewrite of the whole
// library, and it must still travel with an exported copy.
test('a playhead is kept apart from the library it belongs to', async t => {
  const { base, dataDir } = await start(t);
  await post(base, '/api/roster', { text: CSV });
  const first = await (await post(base, '/api/refresh')).json();
  const id = first.data.videos[0].id;

  await post(base, '/api/position', { id, seconds: 120 });
  assert.equal(fs.existsSync(path.join(dataDir, 'positions.json')), true, 'the playhead has its own file');
  const stored = JSON.parse(fs.readFileSync(path.join(dataDir, 'youtubecurator.json'), 'utf8'));
  assert.equal(stored.videos.find(v => v.id === id).resume, 0, 'the library is not rewritten for it');

  const exported = JSON.parse(await (await fetch(base + '/api/export')).text());
  assert.equal(exported.data.videos.find(v => v.id === id).resume, 120, 'and it travels in a backup');

  await post(base, '/api/reset', {});
  assert.equal(fs.existsSync(path.join(dataDir, 'positions.json')), false, 'a fresh library keeps none');
});

test('a channel that posted more than its feed carries is named, not silently short', async t => {
  let feed = feedWith(A, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15].map(day));
  const { base } = await start(t, { fetchImpl: async () => ({ ok: true, text: async () => feed }) });
  await post(base, '/api/roster', { text: oneChannel });

  const first = await (await post(base, '/api/refresh')).json();
  assert.equal(first.data.meta.missed.length, 0, 'nothing was skipped the first time');

  // Fifteen newer videos: the ones between were never in any feed this app saw.
  feed = feedWith(A, [16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30].map(day));
  const second = await (await post(base, '/api/refresh')).json();
  assert.equal(second.report.missed, 1);
  assert.equal(second.data.meta.missed[0].ch, A);

  // A feed that overlaps what is stored proves nothing was skipped, and clears the note.
  feed = feedWith(A, [25, 26, 27, 28, 29, 30].map(day));
  const third = await (await post(base, '/api/refresh')).json();
  assert.equal(third.data.meta.missed.length, 0);
});

test('a feed that fails once is asked again before it is reported', async t => {
  let calls = 0;
  const { base } = await start(t, {
    fetchImpl: async url => {
      calls += 1;
      if (calls === 1) return { ok: false, status: 503, text: async () => '' };
      const id = /channel_id=([A-Za-z0-9_-]+)/.exec(url)[1];
      return { ok: true, text: async () => feedFor(id) };
    }
  });
  await post(base, '/api/roster', { text: oneChannel });
  const body = await (await post(base, '/api/refresh')).json();
  assert.equal(body.report.errors.length, 0, 'a single server error is not a failed channel');
  assert.equal(body.data.videos.length, 1);
  assert.equal(calls, 2, 'it was asked twice');
});

test('a second try asks only the channels that failed', async t => {
  const asked = [];
  const { base } = await start(t, {
    fetchImpl: async url => {
      const id = /channel_id=([A-Za-z0-9_-]+)/.exec(url)[1];
      asked.push(id);
      // A refusal by name is not retried, so this stays a failure on the first check.
      if (id === B) return { ok: false, status: 404, text: async () => '' };
      return { ok: true, text: async () => feedFor(id) };
    }
  });
  await post(base, '/api/roster', { text: CSV });
  await post(base, '/api/refresh');
  const failed = (await (await fetch(base + '/api/state')).json()).data.meta.feedErrors;
  assert.deepEqual(failed.map(f => f.ch), [B]);

  asked.length = 0;
  const again = await (await post(base, '/api/refresh', { only: [B] })).json();
  assert.deepEqual(asked, [B], 'only the failed channel was asked');
  assert.equal(again.data.meta.feedErrors.length, 1, 'and it is still reported');
  assert.equal(again.data.videos.length, 1, 'the videos already known are untouched');
});

test('a failure note leaves with its channel, so New never counts more than the roster', async t => {
  const C = 'UCnotarealchannelid00000';
  const three = CSV + `${C},http://www.youtube.com/channel/${C},Gone Soon\n`;
  const { base } = await start(t, {
    // A refusal by name is not retried, so all three stay failures on the first check.
    fetchImpl: async () => ({ ok: false, status: 404, text: async () => '' })
  });
  await post(base, '/api/roster', { text: three });
  const first = await (await post(base, '/api/refresh')).json();
  assert.equal(first.data.meta.feedErrors.length, 3);

  // Import a roster that no longer lists C: its note goes with it.
  const { data } = await (await post(base, '/api/roster', { text: CSV })).json();
  assert.equal(data.channels.length, 2);
  assert.deepEqual(data.meta.feedErrors.map(e => e.ch).sort(), [A, B].sort());
  assert.ok(data.meta.feedErrors.length <= data.channels.length, 'never more failures than channels');

  // Removing a channel by hand does the same.
  await post(base, '/api/channels/remove', { id: B });
  const after = (await (await fetch(base + '/api/state')).json()).data;
  assert.deepEqual(after.meta.feedErrors.map(e => e.ch), [A]);
});

test('a snoozed channel is left out of checks until its day passes', async t => {
  const asked = [];
  const { base } = await start(t, {
    fetchImpl: async url => {
      const id = /channel_id=([A-Za-z0-9_-]+)/.exec(url)[1];
      asked.push(id);
      return { ok: true, text: async () => feedFor(id) };
    }
  });
  await post(base, '/api/roster', { text: CSV });
  await post(base, '/api/channels/snooze', { id: A, days: 7 });

  asked.length = 0;
  await post(base, '/api/refresh');
  assert.deepEqual(asked, [B], 'the sleeping channel is not asked');
  assert.equal((await (await fetch(base + '/api/state')).json()).data.channels.length, 2, 'and it stays on the roster');

  await post(base, '/api/channels/snooze', { id: A, days: 0 });
  asked.length = 0;
  await post(base, '/api/refresh');
  assert.deepEqual(asked.sort(), [A, B].sort(), 'waking it puts it back in the check');
});

test('a channel can be added by its own address', async t => {
  const { base } = await start(t);
  const byLink = await (await post(base, '/api/channels/add', {
    text: 'https://www.youtube.com/channel/' + A
  })).json();
  assert.equal(byLink.report.added, 1);
  assert.equal(byLink.data.channels[0].id, A);

  const again = await (await post(base, '/api/channels/add', { text: A })).json();
  assert.equal(again.report.added, 0, 'the same channel is not added twice');

  assert.equal((await post(base, '/api/channels/add', { text: 'not a channel' })).status, 400);
  assert.equal((await post(base, '/api/channels/add', {})).status, 400);
});

// A handle does not carry the id; the channel's own page does, and it is read once.
test('an @handle is looked up, and the page names the channel', async t => {
  const { base } = await start(t, {
    fetchImpl: async url => {
      if (url.includes('/@')) {
        return { ok: true, text: async () => '<script>{"channelId":"' + B + '"}</script>' };
      }
      const id = /channel_id=([A-Za-z0-9_-]+)/.exec(url)[1];
      return { ok: true, text: async () => feedFor(id) };
    }
  });
  const added = await (await post(base, '/api/channels/add', { text: 'https://www.youtube.com/@mkbhd' })).json();
  assert.equal(added.report.added, 1);
  assert.equal(added.data.channels[0].id, B);
  assert.equal(added.data.channels[0].handle, '@mkbhd');
});

test('a channel that left the roster takes its videos with it', async t => {
  const { base } = await start(t);
  await post(base, '/api/roster', { text: CSV });
  await post(base, '/api/refresh');
  const first = await (await fetch(base + '/api/state')).json();
  const gone = first.data.videos.find(v => v.ch === A);
  await post(base, '/api/saved', { id: gone.id, saved: true });
  await post(base, '/api/watched', { id: gone.id, watched: true });

  const after = await (await post(base, '/api/channels/remove', { id: A })).json();
  assert.equal(after.data.channels.length, 1);
  assert.deepEqual(after.data.videos.map(v => v.ch), [B], 'the removed channel leaves no videos');
  assert.equal((await post(base, '/api/channels/remove', { id: 'UCnotarealchannelid00000' })).status, 404);
});

test('videos of a channel off the roster are hidden even when already stored', async t => {
  const { base, dataDir } = await start(t);
  fs.writeFileSync(path.join(dataDir, 'youtubecurator.json'), JSON.stringify({
    channels: [{ id: A, name: 'Kept' }],
    videos: [
      { id: 'aaaaaaaaaaa', ch: A, title: 'Kept video', published: '2026-12-05T18:00:00Z' },
      { id: 'bbbbbbbbbbb', ch: B, title: 'Gone video', published: '2026-12-05T18:00:00Z', saved: true }
    ]
  }));
  const body = await (await fetch(base + '/api/state')).json();
  assert.deepEqual(body.data.videos.map(v => v.id), ['aaaaaaaaaaa']);
});

test('a saved copy from a channel off the roster does not bring it back', async t => {
  const { base } = await start(t);
  await post(base, '/api/roster', { text: CSV });
  const first = await (await post(base, '/api/refresh')).json();
  const gone = first.data.videos.find(v => v.ch === A);
  await post(base, '/api/channels/remove', { id: A });

  const back = await (await post(base, '/api/marks/restore', {
    saved: [gone], watched: [{ id: gone.id }]
  })).json();
  assert.equal(back.report.saved, 0);
  assert.equal(back.data.videos.some(v => v.id === gone.id), false);
});

test('the local source asks for the height the reader chose', async t => {
  let asked = null;
  const { base } = await start(t, {
    hasYtdlp: async () => true,
    stream: async (id, options) => { asked = options; return { url: 'https://example.test/x.mp4' }; }
  });
  await post(base, '/api/settings', { localQuality: 720 });
  await fetch(base + '/api/stream?id=aaaaaaaaaaa');
  assert.equal(asked.quality, 720);

  const junk = await (await post(base, '/api/settings', { localQuality: 9999 })).json();
  assert.equal(junk.data.settings.localQuality, 1080, 'a height that is not offered falls back');
});

test('the install manifest is served as one', async t => {
  const { base } = await start(t);
  const res = await fetch(base + '/manifest.webmanifest');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/manifest+json; charset=utf-8');
  assert.equal((await res.json()).display, 'standalone');
});
