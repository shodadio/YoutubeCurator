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
import { resolveStream as realResolveStream, ytdlpAvailable as realYtdlpAvailable } from './stream.js';
import { isVideoId } from './common.js';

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

// The public folder holds exactly four kinds of file. The image type matters: these are served
// with nosniff, so an icon sent as opaque bytes is an icon the browser refuses to draw.
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.png': 'image/png'
};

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
function requireJson(req) {
  const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (type !== 'application/json') {
    throw Object.assign(new Error('Send this request as application/json.'), { status: 415 });
  }
}

export function createApp({
  dataDir,
  publicDir = DEFAULT_PUBLIC,
  fetchImpl = fetch,
  stream = realResolveStream,
  hasYtdlp = realYtdlpAvailable
} = {}) {
  if (!dataDir) throw new Error('createApp needs a dataDir');

  let ytdlp = null;
  const ytdlpOnce = () => {
    if (!ytdlp) ytdlp = Promise.resolve().then(() => hasYtdlp()).catch(() => false);
    return ytdlp;
  };

  const current = () => loadStore(dataDir);

  // The newest daily copy, read and cleaned the same way the library itself is. A name means there
  // is a copy to offer; when there is none, or the newest one cannot be read, only the reason the
  // folder stayed put is worth keeping. A button that offers nothing beats one that offers a
  // damaged file.
  function snapshotInfo() {
    const newest = newestSnapshot(dataDir);
    if (!newest) return null;
    try {
      const data = normalise(JSON.parse(fs.readFileSync(newest.file, 'utf8')));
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
          const merged = mergeVideos(data.videos, result.videos);
          data.videos = merged.videos;
          data.meta.feedErrors = result.errors;
          data.meta.lastChecked = new Date().toISOString();
          saveStore(dataDir, data);
          return {
            data,
            report: {
              checked: channels.length - new Set(result.errors.map(e => e.ch)).size,
              added: merged.added,
              errors: result.errors,
              lastChecked: data.meta.lastChecked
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
      if (!route.startsWith('/api/')) { serveStatic(req, res, url); return; }
      if (req.method === 'POST') requireJson(req);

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
        const { data } = current();
        if (!data.channels.length) {
          json(res, 200, { data, report: { checked: 0, added: 0, errors: [], lastChecked: data.meta.lastChecked } });
          return;
        }
        if (String(req.headers.accept || '').includes('application/x-ndjson')) {
          await streamRefresh(res, data.channels);
          return;
        }
        json(res, 200, await refreshOnce(data.channels));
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
            error: 'That file carried no channel ids. YoutubeCurator reads subscriptions.csv from Google Takeout, or an OPML export.',
            skipped: parsed.skipped
          });
          return;
        }
        const { data } = current();
        data.channels = parsed.channels;
        saveStore(dataDir, data);
        json(res, 200, {
          data,
          report: { channels: parsed.channels.length, skipped: parsed.skipped, format: parsed.format }
        });
        return;
      }

      if (route === '/api/channels/remove' && req.method === 'POST') {
        const body = await readJson(req);
        const { data } = current();
        data.channels = data.channels.filter(c => c.id !== body.id);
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
        // A video that is marked watched starts at the beginning next time: a bookmark on it would
        // only drag you back into something you said you had finished.
        if (video.watched) video.resume = 0;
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
        for (const video of data.videos) {
          if (!ids || ids.has(video.id)) { video.watched = true; video.resume = 0; }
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
        video.resume = Math.max(0, Math.min(86400, Math.round(seconds)));
        saveStore(dataDir, data);
        json(res, 200, { resume: video.resume });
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
        data.meta.lastChecked = '';
        saveStore(dataDir, data);
        json(res, 200, { data, exportedAt: read.exportedAt });
        return;
      }

      if (route === '/api/reset' && req.method === 'POST') {
        const data = emptyState();
        saveStore(dataDir, data);
        json(res, 200, { data });
        return;
      }

      // ---- the local stream ----
      if (route === '/api/stream' && req.method === 'GET') {
        const id = url.searchParams.get('id') || '';
        if (!isVideoId(id)) { json(res, 400, { error: 'That is not a video id.', code: 'bad-id' }); return; }
        if (!(await ytdlpOnce())) {
          json(res, 501, {
            error: 'yt-dlp is not installed on this machine, so the local source cannot resolve a stream.',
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
            .then(() => stream(id))
            .catch(error => ({ error: String((error && error.message) || error), code: 'failed' }))
            .finally(() => { streams.delete(id); });
          streams.set(id, pending);
        }
        const result = await pending;
        if (result.url) { json(res, 200, { url: result.url }); return; }
        json(res, 502, { error: result.error || 'yt-dlp returned nothing.', code: result.code || 'failed' });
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
