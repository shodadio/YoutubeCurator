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
});

test('export then import restores, and reset clears', async t => {
  const { base } = await start(t);
  await post(base, '/api/roster', { text: CSV });
  await post(base, '/api/refresh');

  const exported = await (await fetch(base + '/api/export')).text();
  const envelope = JSON.parse(exported);
  assert.equal(envelope.app, 'quiet');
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
  assert.match(await page.text(), /Quiet/);

  assert.equal((await fetch(base + '/app.css')).status, 200);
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
