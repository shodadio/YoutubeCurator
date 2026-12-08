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
