// One small HTTP server: the static app, the store, one Atom fetch per channel on demand,
// and the yt-dlp stream resolver. No accounts, no keys, no third-party service of our own.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  loadStore, saveStore, emptyState, mergeVideos, normalise
} from './store.js';
import { parseRoster } from './roster.js';
import { fetchAll } from './feed.js';
import { buildBackup, readBackup } from './backup.js';
import { newestSnapshot } from './snapshots.js';
import {
  loadPositions, savePosition, forgetPosition, forgetPositions, clearPositions, applyPositions
} from './positions.js';
import { resolveStream as realResolveStream, ytdlpAvailable as realYtdlpAvailable } from './stream.js';
import { CHANNEL_ID, isVideoId } from './common.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PUBLIC = path.join(HERE, '..', 'public');
const MAX_BODY = 4 * 1024 * 1024;
// Past the limit there is nothing to keep, but the rest still has to be read: a request paused
// mid-body cannot be finished by the client, and clients that wait for that never see the 413.
// This caps how much of an oversized body we are willing to discard before cutting the socket.
const MAX_DRAIN = 8 * 1024 * 1024;
// A roster this long is already unusual; past it, one click would mean thousands of outbound
// requests, so it is refused by name rather than half-checked.
const MAX_CHANNELS = 5000;
// The page's copy of the reader's marks is capped the same way the library is. A copy past this is
// not a save any more, and the first ones are the ones to lose.
const MAX_MARKS = 5000;

// A note about a channel that has left the roster is about a channel nothing will check again.
// It leaves with the channel: kept, New could name more failures than it has channels to check.
function pruneNotes(data) {
  const meta = data.meta || (data.meta = {});
  const onRoster = new Set(data.channels.map(c => c.id));
  meta.feedErrors = (meta.feedErrors || []).filter(e => e && onRoster.has(e.ch));
  meta.missed = (meta.missed || []).filter(m => m && onRoster.has(m.ch));
}

// A channel taken off the roster takes its videos with it: a removed feed leaves nothing behind
// to show under a name that is no longer on the roster.
function pruneVideos(data) {
  const onRoster = new Set(data.channels.map(c => c.id));
  data.videos = data.videos.filter(video => onRoster.has(video.ch));
}

// The public folder holds exactly five kinds of file. The image and font types matter: these are
// served with nosniff, so an icon or a face sent as opaque bytes is one the browser may refuse.
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  // What makes the app installable on a phone's home screen.
  '.webmanifest': 'application/manifest+json; charset=utf-8'
};

// The names this server answers to unless the operator names others. A request that arrives under
// someone else's hostname is refused: a page on another site can point a hostname it controls at
// this machine, and would otherwise read the library as if it were that site.
const LOCAL_NAMES = ['localhost', '127.0.0.1', '[::1]', '::1'];

function hostNameOf(header) {
  const value = String(header || '').trim().toLowerCase();
  if (!value) return '';
  // An IPv6 literal keeps its brackets, so it is compared as written.
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    return end === -1 ? '' : value.slice(0, end + 1);
  }
  const colon = value.lastIndexOf(':');
  return colon === -1 ? value : value.slice(0, colon);
}

function json(res, status, value, headers = {}) {
  // A client that hung up mid-request must not take the process down with it.
  if (res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(value);
  res.writeHead(status, Object.assign({
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-length': Buffer.byteLength(body)
  }, headers));
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let refused = false;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (refused) {
        if (size > MAX_DRAIN) req.destroy();
        return;
      }
      if (size > MAX_BODY) {
        // Answer now, but keep reading and discarding so the client can finish sending and
        // actually receive the 413 instead of waiting on a socket we stopped draining.
        refused = true;
        chunks.length = 0;
        reject(Object.assign(new Error('That request is too large.'), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => { if (!refused) resolve(Buffer.concat(chunks).toString('utf8')); });
    req.on('error', reject);
  });
}

async function readJson(req) {
  const text = await readBody(req);
  if (!text.trim()) return {};
  let value;
  try { value = JSON.parse(text); }
  catch { throw Object.assign(new Error('That request was not valid JSON.'), { status: 400 }); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw Object.assign(new Error('That request must be a JSON object.'), { status: 400 });
  }
  return value;
}

// Another site cannot send this type without a preflight this server never answers, so requiring
// it closes the cross-site "reset the localhost app" hole that local servers usually leave open.
// A snoozed channel is left out of checks until its day passes. Its videos stay where they are.
const snoozed = channel => Boolean(channel.snoozedUntil && Date.parse(channel.snoozedUntil) > Date.now());

// A channel that answered with a full feed whose oldest entry is newer than the newest video ever
// stored posted more than one feed can carry since the last check. Those videos are not reachable
// from here, so the library records the gap instead of looking complete.
function missedBeyond(videos, feeds) {
  const newest = new Map();
  for (const video of videos) {
    if (!video.published) continue;
    const at = Date.parse(video.published);
    if (!Number.isFinite(at)) continue;
    if (!newest.has(video.ch) || at > newest.get(video.ch)) newest.set(video.ch, at);
  }
  return feeds
    .filter(feed => feed.full && feed.oldest && newest.has(feed.ch) && feed.oldest > newest.get(feed.ch))
    .map(feed => feed.ch);
}

function requireJson(req) {
  const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (type !== 'application/json') {
    throw Object.assign(new Error('Send this request as application/json.'), { status: 415 });
  }
}

// A browser says where a write came from, and cannot be made to lie about it. The JSON rule above
// already costs another site a preflight this server never answers; this closes the rest — a
// hostname borrowed by rebinding is the same origin on paper, but the browser still says so.
function requireOwnOrigin(req) {
  const from = 'That request came from another site, so it was refused.';
  const site = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
  if (site && site !== 'same-origin' && site !== 'none') {
    throw Object.assign(new Error(from), { status: 403 });
  }
  const origin = req.headers.origin;
  // No Origin at all is not a browser: there is nothing to compare, and nothing able to forge it.
  if (origin === undefined) return;
  let said;
  try { said = new URL(String(origin)); } catch { said = null; }
  const host = String(req.headers.host || '').trim().toLowerCase();
  if (said && said.host.toLowerCase() === host) return;
  // Behind a proxy the server can be addressed by a name the page was never served under, so
  // Origin and Host disagree while the request is still the page's own. The browser already
  // answered sec-fetch-site: same-origin above, and it cannot be made to lie about that; a
  // client that is not a browser has to write that header by hand, and had no one to fool.
  if (site === 'same-origin') return;
  throw Object.assign(new Error(from), { status: 403 });
}

export function createApp({
  dataDir,
  publicDir = DEFAULT_PUBLIC,
  fetchImpl = fetch,
  stream = realResolveStream,
  hasYtdlp = realYtdlpAvailable,
  hosts = []
} = {}) {
  if (!dataDir) throw new Error('createApp needs a dataDir');

  // Anything beyond loopback has to be said out loud: a name is what stops another site from
  // borrowing this machine's address and reading the library. A lone `*` names every host at
  // once: the server is behind a proxy the operator controls (a platform's), which answers under
  // a name no build could have written down.
  const names = hosts.map(name => String(name).toLowerCase());
  const answerAny = names.includes('*');
  const answeringTo = new Set(LOCAL_NAMES.concat(answerAny ? [] : names));

  let ytdlp = null;
  const ytdlpOnce = () => {
    if (!ytdlp) ytdlp = Promise.resolve().then(() => hasYtdlp()).catch(() => false);
    return ytdlp;
  };

  // The library, with the playheads written since it was last saved laid over it. The playheads
  // live in their own file, so saving one never rewrites the library.
  const current = () => {
    const loaded = loadStore(dataDir);
    pruneVideos(loaded.data);
    const positions = loadPositions(dataDir);
    loaded.data = Object.assign(loaded.data, {
      videos: applyPositions(loaded.data.videos, positions)
    });
    return loaded;
  };

  // A channel can arrive as its own address instead of a file. A handle does not carry the id, so
  // it is looked up once from YouTube's own page; a /channel/ link is read as it is.
  async function channelFrom(text) {
    const value = String(text || '').trim();
    const byId = /UC[A-Za-z0-9_-]{20,24}/.exec(value);
    if (byId && CHANNEL_ID.test(byId[0])) return { id: byId[0] };
    const handle = /@([A-Za-z0-9._-]{3,30})/.exec(value);
    if (!handle) return null;
    let res;
    try {
      res = await fetchImpl('https://www.youtube.com/@' + handle[1], {
        headers: { 'user-agent': 'YoutubeCurator/0.1 (personal subscriptions reader)' }
      });
    } catch {
      return { error: 'That handle could not be looked up just now. Try again, or paste a link that carries the channel id.' };
    }
    if (!res.ok) return { error: 'YouTube answered HTTP ' + res.status + ' for that handle.' };
    const html = await res.text();
    const found = /"channelId":"(UC[A-Za-z0-9_-]{20,24})"/.exec(html)
      || /channel_id=(UC[A-Za-z0-9_-]{20,24})/.exec(html);
    return found ? { id: found[1], name: '@' + handle[1] } : { error: 'That page did not name a channel id, so nothing was added.' };
  }

  // The newest daily copy, read and cleaned the same way the library itself is. A name means there
  // is a copy to offer; when there is none, or the newest one cannot be read, only the reason the
  // folder stayed put is worth keeping. A button that offers nothing beats one that offers a
  // damaged file.
  function snapshotInfo() {
    const newest = newestSnapshot(dataDir);
    if (!newest) return null;
    try {
      const data = normalise(JSON.parse(fs.readFileSync(newest.file, 'utf8')));
      pruneVideos(data);
      if (!data.channels.length && !data.videos.length) return { notice: newest.notice };
      return { name: newest.name, channels: data.channels.length, videos: data.videos.length, data, notice: newest.notice };
    } catch { return { notice: newest.notice }; }
  }

  // One check at a time: a second click, or a hostile client, joins the check already in flight
  // instead of asking every channel on the roster all over again. A page watching the check adds
  // a sink here and is told each time a channel answers.
  let checking = null;
  const progressSinks = new Set();
  function refreshOnce(channels) {
    const ids = new Set(channels.map(c => c.id));
    if (!checking) {
      checking = Promise.resolve()
        .then(() => fetchAll(channels, {
          fetchImpl,
          onProgress: (done, total) => {
            for (const sink of progressSinks) sink(done, total);
          }
        }))
        .then(result => {
          // Re-read the store: a watched mark or a roster edit may have landed while the feeds
          // were out, and saving the pre-fetch copy would quietly undo it.
          const { data } = current();
          const at = new Date().toISOString();
          // The feed names its channel too, so a rename on YouTube reaches the roster without
          // another import.
          for (const feed of result.feeds) {
            const channel = data.channels.find(c => c.id === feed.ch);
            if (channel && feed.title && channel.name !== feed.title) channel.name = feed.title;
          }
          const missed = missedBeyond(data.videos, result.feeds);
          const merged = mergeVideos(data.videos, result.videos);
          data.videos = merged.videos;
          // Errors and gaps belong to the channels they came from: checking three channels must
          // not erase what the last check learned about the rest.
          data.meta.feedErrors = (data.meta.feedErrors || []).filter(e => !ids.has(e.ch)).concat(result.errors);
          data.meta.missed = (data.meta.missed || []).filter(m => !ids.has(m.ch))
            .concat(missed.map(ch => ({ ch, at })));
          data.meta.lastChecked = at;
          saveStore(dataDir, data);
          return {
            data,
            report: {
              checked: channels.length - new Set(result.errors.map(e => e.ch)).size,
              added: merged.added,
              errors: result.errors,
              missed: missed.length,
              lastChecked: at
            }
          };
        })
        .finally(() => { checking = null; });
    }
    return checking;
  }

  // A page that asks for lines watches the check: one line as each channel answers, then the same
  // answer the plain request gives. It is still one request, sent once — the page only reads it
  // as it arrives instead of waiting for the end.
  async function streamRefresh(res, channels) {
    const send = value => {
      if (res.writableEnded || res.destroyed) return;
      res.write(JSON.stringify(value) + '\n');
    };
    res.writeHead(200, {
      'content-type': 'application/x-ndjson; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff'
    });
    const sink = (done, total) => send({ progress: { done, total } });
    progressSinks.add(sink);
    try {
      const result = await refreshOnce(channels);
      send({ data: result.data, report: result.report });
    } catch (error) {
      console.error(error);
      send({ error: 'Something went wrong on the server.' });
    } finally {
      progressSinks.delete(sink);
      if (!res.writableEnded) res.end();
    }
  }

  // yt-dlp is a heavy process: asking twice for the same video shares one run, and a client that
  // asks for many at once is told to wait rather than allowed to fork the machine to death.
  const streams = new Map();
  const MAX_STREAMS = 4;

  function serveStatic(req, res, url) {
    let rel;
    try { rel = decodeURIComponent(url.pathname); }
    catch { json(res, 400, { error: 'That path is not valid.' }); return; }
    if (rel.includes('\0')) { json(res, 400, { error: 'That path is not valid.' }); return; }
    if (rel === '/' || rel === '') rel = '/index.html';
    const file = path.join(publicDir, rel);
    if (!file.startsWith(publicDir + path.sep)) { json(res, 404, { error: 'Not found.' }); return; }
    fs.readFile(file, (error, buffer) => {
      if (error) { json(res, 404, { error: 'Not found.' }); return; }
      // Code and markup are revalidated on every load: after an update the app must never
      // run a cached copy of yesterday's script.
      const ext = path.extname(file);
      res.writeHead(200, {
        'content-type': TYPES[ext] || 'application/octet-stream',
        'cache-control': ext === '.js' || ext === '.html' ? 'no-cache' : 'public, max-age=300',
        'x-content-type-options': 'nosniff'
      });
      res.end(buffer);
    });
  }

  return async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const route = url.pathname;
    res.on('error', () => { /* the client went away; nothing to answer */ });

    try {
      // Before anything is read or served: does this request arrive under a name we answer to?
      if (!answerAny && !answeringTo.has(hostNameOf(req.headers.host))) {
        json(res, 403, {
          error: 'This server answers only to the names it was started with. Open it by one of those.'
        });
        return;
      }
      if (!route.startsWith('/api/')) { serveStatic(req, res, url); return; }
      if (req.method === 'POST') { requireJson(req); requireOwnOrigin(req); }

      // ---- reading state ----
      if (route === '/api/state' && req.method === 'GET') {
        const { data, error, notice } = current();
        const copy = snapshotInfo();
        json(res, 200, {
          data,
          meta: Object.assign({}, data.meta, {
            ytdlp: await ytdlpOnce(),
            // A bad file, or a library or a folder still under its old name: say why in Settings.
            storeError: [error, notice, copy && copy.notice].filter(Boolean).join(' '),
            // What Settings can offer to bring back, without reading the copy again. The folder may
            // have stayed put, so the copy is offered from wherever it was read.
            snapshot: copy && copy.name
              ? { name: copy.name, channels: copy.channels, videos: copy.videos }
              : null
          })
        });
        return;
      }

      // ---- checking the roster, on demand only ----
      // The same run answers either way: one JSON answer, or lines a page can watch if it asks
      // for them. It is still one request, sent once.
      if (route === '/api/refresh' && req.method === 'POST') {
        // An optional list asks for those channels only: the second try at the ones that failed.
        const body = await readJson(req);
        const wanted = Array.isArray(body.only) ? new Set(body.only) : null;
        const { data } = current();
        const channels = data.channels.filter(channel =>
          !snoozed(channel) && (!wanted || wanted.has(channel.id)));
        if (!channels.length) {
          json(res, 200, { data, report: { checked: 0, added: 0, errors: [], missed: 0, lastChecked: data.meta.lastChecked } });
          return;
        }
        if (String(req.headers.accept || '').includes('application/x-ndjson')) {
          await streamRefresh(res, channels);
          return;
        }
        json(res, 200, await refreshOnce(channels));
        return;
      }

      // ---- roster in, roster out ----
      if (route === '/api/roster' && req.method === 'POST') {
        const body = await readJson(req);
        if (typeof body.text !== 'string') {
          json(res, 400, { error: 'No file contents were sent.' });
          return;
        }
        const parsed = parseRoster(body.text, typeof body.filename === 'string' ? body.filename : '');
        if (parsed.channels.length > MAX_CHANNELS) {
          json(res, 400, {
            error: 'That file lists ' + parsed.channels.length + ' channels. YoutubeCurator checks at most ' +
              MAX_CHANNELS + ' in one roster.'
          });
          return;
        }
        if (!parsed.channels.length) {
          json(res, 400, {
            error: 'That file carried no channel ids. YoutubeCurator reads subscriptions.csv from Google Takeout, or an OPML file from another reader.',
            skipped: parsed.skipped
          });
          return;
        }
        const { data } = current();
        // Importing replaces the roster. A channel that is still listed keeps the snooze it had;
        // the videos of one that is not listed leave with it, so nothing is shown under a channel
        // that is no longer on the roster.
        data.channels = parsed.channels.map(c => {
          const prior = data.channels.find(x => x.id === c.id);
          return Object.assign({}, c, { snoozedUntil: prior ? prior.snoozedUntil : '' });
        });
        pruneVideos(data);
        pruneNotes(data);
        saveStore(dataDir, data);
        json(res, 200, {
          data,
          report: { channels: parsed.channels.length, skipped: parsed.skipped, format: parsed.format }
        });
        return;
      }

      // A lost library takes its marks with it: the page puts the roster back from its own copy,
      // and then asks for the saves and watched marks to be put back too. A saved video that is no
      // longer in the store is put back whole, because a save older than a feed cannot be fetched
      // again from anywhere.
      if (route === '/api/marks/restore' && req.method === 'POST') {
        const body = await readJson(req);
        const { data } = current();
        const list = value => (Array.isArray(value) ? value.slice(0, MAX_MARKS) : []);
        const wasSaved = new Set(data.videos.filter(v => v.saved).map(v => v.id));
        const wasWatched = new Set(data.videos.filter(v => v.watched).map(v => v.id));
        const known = new Map(data.videos.map(v => [v.id, v]));
        const onRoster = new Set(data.channels.map(c => c.id));

        for (const record of list(body.saved)) {
          const clean = normalise({ videos: [record] }).videos[0];
          if (!clean) continue;
          const video = known.get(clean.id);
          if (video) { video.saved = true; continue; }
          // A saved video is put back whole only while its channel is still on the roster.
          if (!onRoster.has(clean.ch)) continue;
          data.videos.push(Object.assign(clean, { saved: true }));
          known.set(clean.id, clean);
        }

        const at = new Date().toISOString();
        for (const mark of list(body.watched)) {
          if (!mark || typeof mark.id !== 'string') continue;
          const video = known.get(mark.id);
          if (!video) continue;
          video.watched = true;
          video.watchedAt = typeof mark.watchedAt === 'string' && !Number.isNaN(Date.parse(mark.watchedAt))
            ? new Date(mark.watchedAt).toISOString()
            : at;
        }

        data.videos = normalise({ videos: data.videos }).videos;
        const saved = data.videos.filter(v => v.saved && !wasSaved.has(v.id)).length;
        const watched = data.videos.filter(v => v.watched && !wasWatched.has(v.id)).length;
        if (saved || watched) saveStore(dataDir, data);
        json(res, 200, { data, report: { saved, watched } });
        return;
      }

      // Removing a channel takes its videos with it: nothing from a channel that is no longer on
      // the roster is left to show, saved or not.
      if (route === '/api/channels/remove' && req.method === 'POST') {
        const body = await readJson(req);
        const { data } = current();
        const channel = data.channels.find(c => c.id === body.id);
        if (!channel) { json(res, 404, { error: 'No such channel in the roster.' }); return; }
        data.channels = data.channels.filter(c => c.id !== body.id);
        pruneVideos(data);
        pruneNotes(data);
        saveStore(dataDir, data);
        json(res, 200, { data });
        return;
      }

      // One channel by its own address: a /channel/ link, an @handle, or a channel id on its own.
      if (route === '/api/channels/add' && req.method === 'POST') {
        const body = await readJson(req);
        if (typeof body.text !== 'string' || !body.text.trim()) {
          json(res, 400, { error: 'Paste a channel address first.' });
          return;
        }
        const found = await channelFrom(body.text);
        if (!found) {
          json(res, 400, {
            error: 'That is not a channel address. Paste a youtube.com/channel/UC\u2026 link, or one that names the @handle.'
          });
          return;
        }
        if (found.error) { json(res, 400, { error: found.error }); return; }
        const { data } = current();
        const already = data.channels.find(c => c.id === found.id);
        if (already) {
          already.snoozedUntil = '';
          saveStore(dataDir, data);
          json(res, 200, { data, report: { added: 0, name: already.name } });
          return;
        }
        const channel = {
          id: found.id,
          name: found.name || found.id,
          handle: found.name && found.name.startsWith('@') ? found.name : '',
          snoozedUntil: ''
        };
        data.channels.push(channel);
        data.channels.sort((a, b) => a.name.localeCompare(b.name));
        saveStore(dataDir, data);
        json(res, 200, { data, report: { added: 1, name: channel.name } });
        return;
      }

      // Snoozing leaves the channel in the roster and its videos where they are, and keeps it out
      // of every check until the day passes. No days means wake it.
      if (route === '/api/channels/snooze' && req.method === 'POST') {
        const body = await readJson(req);
        const { data } = current();
        const channel = data.channels.find(c => c.id === body.id);
        if (!channel) { json(res, 404, { error: 'No such channel in the roster.' }); return; }
        const days = Number(body.days);
        channel.snoozedUntil = Number.isFinite(days) && days > 0
          ? new Date(Date.now() + Math.min(365, days) * 864e5).toISOString()
          : '';
        saveStore(dataDir, data);
        json(res, 200, { data });
        return;
      }

      // ---- watching ----
      if (route === '/api/watched' && req.method === 'POST') {
        const body = await readJson(req);
        const { data } = current();
        const video = data.videos.find(v => v.id === body.id);
        if (!video) { json(res, 404, { error: 'No such video in the store.' }); return; }
        video.watched = body.watched !== false;
        // The day it was marked, so a mark is not just a yes with no history behind it.
        video.watchedAt = video.watched ? new Date().toISOString() : '';
        // A video that is marked watched starts at the beginning next time: a bookmark on it would
        // only drag you back into something you said you had finished.
        if (video.watched) { video.resume = 0; forgetPosition(dataDir, video.id); }
        saveStore(dataDir, data);
        json(res, 200, { data });
        return;
      }

      if (route === '/api/watched-all' && req.method === 'POST') {
        const body = await readJson(req);
        const { data } = current();
        if ('ids' in body && !Array.isArray(body.ids)) {
          json(res, 400, { error: 'Send the ids to mark as a list.' });
          return;
        }
        const ids = Array.isArray(body.ids) ? new Set(body.ids) : null;
        const at = new Date().toISOString();
        const changed = [];
        const dropped = [];
        for (const video of data.videos) {
          if (ids && !ids.has(video.id)) continue;
          // What it was before, so the same press can be taken back. One already watched is left
          // out: there is nothing to undo on it.
          if (!video.watched) {
            changed.push({ id: video.id, watched: false, watchedAt: video.watchedAt || '', resume: video.resume || 0 });
          }
          if (video.resume) dropped.push(video.id);
          video.watched = true;
          video.watchedAt = at;
          video.resume = 0;
        }
        forgetPositions(dataDir, dropped);
        saveStore(dataDir, data);
        json(res, 200, { data, changed });
        return;
      }

      // The one press that can hide a whole screen is the one press worth taking back.
      if (route === '/api/watched-restore' && req.method === 'POST') {
        const body = await readJson(req);
        if (!Array.isArray(body.marks)) {
          json(res, 400, { error: 'Send the marks to put back as a list.' });
          return;
        }
        const { data } = current();
        for (const mark of body.marks) {
          if (!mark || typeof mark.id !== 'string') continue;
          const video = data.videos.find(v => v.id === mark.id);
          if (!video) continue;
          video.watched = mark.watched === true;
          video.watchedAt = video.watched && typeof mark.watchedAt === 'string'
            && !Number.isNaN(Date.parse(mark.watchedAt))
            ? new Date(mark.watchedAt).toISOString()
            : '';
          video.resume = Number.isFinite(mark.resume) && mark.resume > 0
            ? Math.min(86400, Math.round(mark.resume))
            : 0;
          if (video.resume) savePosition(dataDir, video.id, video.resume);
        }
        saveStore(dataDir, data);
        json(res, 200, { data });
        return;
      }

      // ---- saving ----
      if (route === '/api/saved' && req.method === 'POST') {
        const body = await readJson(req);
        const { data } = current();
        const video = data.videos.find(v => v.id === body.id);
        if (!video) { json(res, 404, { error: 'No such video in the store.' }); return; }
        video.saved = body.saved !== false;
        saveStore(dataDir, data);
        json(res, 200, { data });
        return;
      }

      // ---- the playhead ----
      // Sent quietly while reading, so a long video opens where it was left. It is a bookmark,
      // not a mark: nothing is watched, nothing moves on the list.
      if (route === '/api/position' && req.method === 'POST') {
        const body = await readJson(req);
        // A missing or malformed playhead is refused rather than read as "start over": a bad
        // request must not be able to wipe the bookmark it was meant to keep.
        const seconds = typeof body.seconds === 'number' ? body.seconds : NaN;
        if (!Number.isFinite(seconds)) {
          json(res, 400, { error: 'Send the playhead as a number of seconds.' });
          return;
        }
        const { data } = current();
        const video = data.videos.find(v => v.id === body.id);
        if (!video) { json(res, 404, { error: 'No such video in the store.' }); return; }
        // The playhead goes to its own small file. The library is not rewritten for a bookmark.
        savePosition(dataDir, video.id, seconds);
        json(res, 200, { resume: Math.max(0, Math.min(86400, Math.round(seconds))) });
        return;
      }

      // ---- bringing back the start of the day ----
      // The daily copy is the library's own format, not a backup envelope. It replaces the library
      // the same way a restore does; the copy itself is left where it is.
      if (route === '/api/snapshots/restore' && req.method === 'POST') {
        const info = snapshotInfo();
        if (!info || !info.name) {
          json(res, 400, { error: 'There is no daily copy to bring back yet. One is kept at the start of each day.' });
          return;
        }
        const data = info.data;
        pruneVideos(data);
        data.meta.lastChecked = '';
        saveStore(dataDir, data);
        json(res, 200, { data, restoredFrom: info.name });
        return;
      }

      // ---- settings ----
      if (route === '/api/settings' && req.method === 'POST') {
        const body = await readJson(req);
        const { data } = current();
        const next = normalise(Object.assign({}, data, { settings: Object.assign({}, data.settings, body) }));
        data.settings = next.settings;
        saveStore(dataDir, data);
        json(res, 200, { data });
        return;
      }

      // ---- your data ----
      if (route === '/api/export' && req.method === 'GET') {
        const { data } = current();
        const body = JSON.stringify(buildBackup(data), null, 2);
        const name = 'youtubecurator-backup-' + new Date().toISOString().slice(0, 10) + '.json';
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'content-disposition': 'attachment; filename="' + name + '"',
          'cache-control': 'no-store',
          'content-length': Buffer.byteLength(body)
        });
        res.end(body);
        return;
      }

      if (route === '/api/import' && req.method === 'POST') {
        const body = await readJson(req);
        const read = readBackup(typeof body.text === 'string' ? body.text : '');
        if (!read.ok) { json(res, 400, { error: read.error }); return; }
        const data = read.data;
        pruneVideos(data);
        data.meta.lastChecked = '';
        saveStore(dataDir, data);
        json(res, 200, { data, exportedAt: read.exportedAt });
        return;
      }

      if (route === '/api/reset' && req.method === 'POST') {
        const data = emptyState();
        saveStore(dataDir, data);
        // A fresh library keeps no bookmarks from the one that was erased.
        clearPositions(dataDir);
        json(res, 200, { data });
        return;
      }

      // ---- the local stream ----
      if (route === '/api/stream' && req.method === 'GET') {
        const id = url.searchParams.get('id') || '';
        if (!isVideoId(id)) { json(res, 400, { error: 'That is not a video id.', code: 'bad-id' }); return; }
        if (!(await ytdlpOnce())) {
          json(res, 501, {
            error: 'The helper program yt-dlp is not installed on this machine, so the local stream cannot be played.',
            code: 'missing'
          });
          return;
        }
        let pending = streams.get(id);
        if (!pending) {
          if (streams.size >= MAX_STREAMS) {
            json(res, 429, { error: 'Several streams are already being resolved. Try again in a moment.', code: 'busy' });
            return;
          }
          pending = Promise.resolve()
            .then(() => stream(id, { quality: current().data.settings.localQuality }))
            .catch(error => ({ error: String((error && error.message) || error), code: 'failed' }))
            .finally(() => { streams.delete(id); });
          streams.set(id, pending);
        }
        const result = await pending;
        if (result.url) { json(res, 200, { url: result.url }); return; }
        json(res, 502, { error: result.error || 'The helper program returned nothing.', code: result.code || 'failed' });
        return;
      }

      json(res, 404, { error: 'No such endpoint.' });
    } catch (error) {
      const status = error && error.status ? error.status : 500;
      json(res, status, { error: status === 500 ? 'Something went wrong on the server.' : error.message });
      if (status === 500) console.error(error);
    }
  };
}
