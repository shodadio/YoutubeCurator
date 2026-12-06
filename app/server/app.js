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
import { resolveStream as realResolveStream, ytdlpAvailable as realYtdlpAvailable } from './stream.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PUBLIC = path.join(HERE, '..', 'public');
const MAX_BODY = 4 * 1024 * 1024;

// The public folder holds exactly three kinds of file.
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8'
};

function json(res, status, value, headers = {}) {
  const body = JSON.stringify(value);
  res.writeHead(status, Object.assign({
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body)
  }, headers));
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY) {
        req.destroy();
        reject(Object.assign(new Error('That request is too large.'), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readJson(req) {
  const text = await readBody(req);
  if (!text.trim()) return {};
  let value;
  try { value = JSON.parse(text); }
  catch { throw Object.assign(new Error('That request was not valid JSON.'), { status: 400 }); }
  return value;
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

  async function refresh(data) {
    const result = await fetchAll(data.channels, { fetchImpl });
    const merged = mergeVideos(data.videos, result.videos);
    data.videos = merged.videos;
    data.meta.feedErrors = result.errors;
    data.meta.lastChecked = new Date().toISOString();
    saveStore(dataDir, data);
    return {
      data,
      report: {
        checked: data.channels.length - new Set(result.errors.map(e => e.ch)).size,
        added: merged.added,
        errors: result.errors,
        lastChecked: data.meta.lastChecked
      }
    };
  }

  function serveStatic(req, res, url) {
    let rel = decodeURIComponent(url.pathname);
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
        'cache-control': ext === '.js' || ext === '.html' ? 'no-cache' : 'public, max-age=300'
      });
      res.end(buffer);
    });
  }

  return async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const route = url.pathname;

    try {
      if (!route.startsWith('/api/')) { serveStatic(req, res, url); return; }

      // ---- reading state ----
      if (route === '/api/state' && req.method === 'GET') {
        const { data, error } = current();
        json(res, 200, {
          data,
          meta: Object.assign({}, data.meta, {
            ytdlp: await ytdlpOnce(),
            storeError: error || ''
          })
        });
        return;
      }

      // ---- checking the roster, on demand only ----
      if (route === '/api/refresh' && req.method === 'POST') {
        const { data } = current();
        if (!data.channels.length) {
          json(res, 200, { data, report: { checked: 0, added: 0, errors: [], lastChecked: data.meta.lastChecked } });
          return;
        }
        json(res, 200, await refresh(data));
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
        if (!parsed.channels.length) {
          json(res, 400, {
            error: 'That file carried no channel ids. Quiet reads subscriptions.csv from Google Takeout, or an OPML export.',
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
        saveStore(dataDir, data);
        json(res, 200, { data });
        return;
      }

      if (route === '/api/watched-all' && req.method === 'POST') {
        const body = await readJson(req);
        const { data } = current();
        const ids = Array.isArray(body.ids) ? new Set(body.ids) : null;
        for (const video of data.videos) {
          if (!ids || ids.has(video.id)) video.watched = true;
        }
        saveStore(dataDir, data);
        json(res, 200, { data });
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
        const name = 'quiet-backup-' + new Date().toISOString().slice(0, 10) + '.json';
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
        if (!(await ytdlpOnce())) {
          json(res, 501, {
            error: 'yt-dlp is not installed on this machine, so the local source cannot resolve a stream.',
            code: 'missing'
          });
          return;
        }
        const result = await stream(id)
          .catch(error => ({ error: String((error && error.message) || error), code: 'failed' }));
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
