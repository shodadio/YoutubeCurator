// The whole library is one JSON file on this machine. No database: a file you can copy,
// read and delete is the point.
import fs from 'node:fs';
import path from 'node:path';
import { CHANNEL_ID, VIDEO_ID } from './common.js';
import { snapshotDaily } from './snapshots.js';

const PLAYERS = ['youtube', 'piped', 'local'];
// A cap on the height asked of the local source. 0 asks for the best there is, which on a phone
// can mean a file far larger than the screen that plays it.
const QUALITIES = [0, 480, 720, 1080, 1440, 2160];

function defaultSettings() {
  return {
    hideWatched: true,
    refreshOnOpen: true,
    player: 'youtube',
    pipedApi: 'api.piped.private.coffee',
    sponsorBlock: true,
    autoRoll: false,
    // On: a card shows the video's own still, which is the picture the post is about. The
    // channel's colour and initial stay behind it while it loads, or if it cannot be found.
    posters: true,
    localQuality: 1080
  };
}

export function emptyState() {
  return {
    version: 1,
    channels: [],
    videos: [],
    settings: defaultSettings(),
    meta: { lastChecked: '', feedErrors: [], missed: [] }
  };
}

const STORE_NAME = 'youtubecurator.json';
// The library carried the old name until the app was renamed: it is moved into place once, on the
// first read or write, so a library nobody exported is still there afterwards.
const LEGACY_NAME = 'quiet.json';
export const storePath = dir => path.join(dir, STORE_NAME);

function adoptLegacyStore(dir) {
  const file = storePath(dir);
  const older = path.join(dir, LEGACY_NAME);
  try {
    if (!fs.existsSync(file) && fs.existsSync(older)) fs.renameSync(older, file);
    return { file };
  } catch (error) {
    // The library is still there under its old name: read it where it is, and say why it stayed.
    // An empty screen would look like the library had been lost to the rename.
    return {
      file: older,
      notice: 'The library could not be moved to ' + STORE_NAME + ' (' + error.message +
        '), so it is being read as ' + LEGACY_NAME + '.'
    };
  }
}

function isIsoDate(value) {
  return typeof value === 'string' && value !== '' && !Number.isNaN(Date.parse(value));
}

// Everything that comes off disk (or out of a backup) goes through here. A bad entry is dropped
// rather than allowed to become a half-rendered row later.
export function normalise(raw) {
  const data = emptyState();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return data;

  const seen = new Set();
  if (Array.isArray(raw.channels)) {
    for (const c of raw.channels) {
      if (!c || typeof c !== 'object') continue;
      const id = typeof c.id === 'string' ? c.id.trim() : '';
      if (!CHANNEL_ID.test(id) || seen.has(id)) continue;
      seen.add(id);
      data.channels.push({
        id,
        name: typeof c.name === 'string' && c.name.trim() ? c.name.trim() : id,
        handle: typeof c.handle === 'string' ? c.handle : '',
        // A snoozed channel keeps its videos here and is left out of checks until the day passes.
        snoozedUntil: isIsoDate(c.snoozedUntil) ? new Date(c.snoozedUntil).toISOString() : ''
      });
    }
    data.channels.sort((a, b) => a.name.localeCompare(b.name));
  }

  const seenVideos = new Set();
  if (Array.isArray(raw.videos)) {
    for (const v of raw.videos) {
      if (!v || typeof v !== 'object') continue;
      const id = typeof v.id === 'string' ? v.id.trim() : '';
      if (!VIDEO_ID.test(id) || seenVideos.has(id)) continue;
      seenVideos.add(id);
      data.videos.push({
        id,
        ch: typeof v.ch === 'string' ? v.ch : '',
        title: typeof v.title === 'string' && v.title.trim() ? v.title.trim() : id,
        // The opening of the video's own description, kept to one brief line for the peek under
        // the title. It is not the description: the feed's full text is never kept here.
        desc: typeof v.desc === 'string' ? v.desc.replace(/\s+/g, ' ').trim().slice(0, 240) : '',
        published: isIsoDate(v.published) ? new Date(v.published).toISOString() : '',
        watched: v.watched === true,
        // When it was marked, so the library can say "watched on Tuesday" and not only "watched".
        watchedAt: v.watched === true && isIsoDate(v.watchedAt) ? new Date(v.watchedAt).toISOString() : '',
        saved: v.saved === true,
        // Where the playhead stopped, in whole seconds. 0 means "from the start".
        resume: Number.isFinite(v.resume) && v.resume > 0 ? Math.min(86400, Math.round(v.resume)) : 0
      });
    }
  }
  data.videos = orderVideos(data.videos);

  const saved = raw.settings && typeof raw.settings === 'object' && !Array.isArray(raw.settings)
    ? raw.settings : {};
  for (const key of ['hideWatched', 'refreshOnOpen', 'sponsorBlock', 'autoRoll', 'posters']) {
    if (typeof saved[key] === 'boolean') data.settings[key] = saved[key];
  }
  if (PLAYERS.includes(saved.player)) data.settings.player = saved.player;
  if (typeof saved.pipedApi === 'string' && /^[a-z0-9.-]{3,253}$/i.test(saved.pipedApi)) {
    data.settings.pipedApi = saved.pipedApi;
  }
  if (QUALITIES.includes(saved.localQuality)) data.settings.localQuality = saved.localQuality;

  const meta = raw.meta && typeof raw.meta === 'object' ? raw.meta : {};
  data.meta.lastChecked = isIsoDate(meta.lastChecked) ? new Date(meta.lastChecked).toISOString() : '';
  if (Array.isArray(meta.feedErrors)) {
    data.meta.feedErrors = meta.feedErrors
      .filter(e => e && typeof e.ch === 'string' && typeof e.message === 'string')
      .slice(0, 200)
      .map(e => ({ ch: e.ch, message: e.message.slice(0, 200) }));
  }
  // Channels that answered with a full feed whose oldest entry was newer than anything ever stored:
  // they posted more than one check can see, and the library says so rather than pretending.
  if (Array.isArray(meta.missed)) {
    data.meta.missed = meta.missed
      .filter(m => m && typeof m.ch === 'string' && isIsoDate(m.at))
      .slice(0, 200)
      .map(m => ({ ch: m.ch, at: new Date(m.at).toISOString() }));
  }
  return data;
}

function orderVideos(videos) {
  return videos.slice().sort((a, b) => {
    const at = a.published ? Date.parse(a.published) : 0;
    const bt = b.published ? Date.parse(b.published) : 0;
    return bt - at;
  });
}

export function loadStore(dir) {
  const { file, notice } = adoptLegacyStore(dir);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { data: emptyState(), fresh: true };
    return { data: emptyState(), error: 'Could not read ' + file + ': ' + error.message };
  }
  try {
    const data = normalise(JSON.parse(text));
    return notice ? { data, notice } : { data };
  } catch {
    // Never throw the file away. Move it aside so it can be looked at by hand.
    const aside = file + '.corrupt-' + Date.now();
    try { fs.renameSync(file, aside); } catch { /* the read error is already reported */ }
    return {
      data: emptyState(),
      error: 'The store file could not be read, so it was set aside as ' + path.basename(aside) + '.'
    };
  }
}

export function saveStore(dir, data) {
  fs.mkdirSync(dir, { recursive: true });
  adoptLegacyStore(dir);
  const file = storePath(dir);
  // Before today's first change, keep the library as the day found it: that copy is the state a
  // reset cannot take away.
  snapshotDaily(dir, file);
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

// A feed hands over its newest fifteen entries every time. Keeping what is already known
// (and what is already marked watched) is the whole job.
export function mergeVideos(existing, incoming, { perChannel = 15, total = 5000 } = {}) {
  const byId = new Map();
  for (const v of existing) byId.set(v.id, v);
  const fresh = new Set();
  for (const v of incoming) {
    const prior = byId.get(v.id);
    if (prior) {
      byId.set(v.id, Object.assign({}, v, {
        // A feed that answers with no description does not blank the peek the video already had.
        desc: v.desc || prior.desc || '',
        watched: prior.watched === true,
        saved: prior.saved === true,
        resume: Number.isFinite(prior.resume) ? prior.resume : 0
      }));
    } else {
      byId.set(v.id, Object.assign({}, v, { watched: false, saved: false, resume: 0 }));
      fresh.add(v.id);
    }
  }
  const list = orderVideos(Array.from(byId.values()));
  // A saved video is kept however old it gets, and it does not use up its channel's fifteen:
  // the reader asked for that one by hand, so a later check must not quietly drop it.
  const pinned = new Set(list.filter(v => v.saved === true).map(v => v.id));
  const per = new Map();
  const kept = [];
  for (const v of list) {
    if (!pinned.has(v.id)) {
      const count = per.get(v.ch) || 0;
      if (count >= perChannel) continue;
      per.set(v.ch, count + 1);
    }
    kept.push(v);
  }
  // `added` is what the reader is told about, so it counts only the videos that were kept.
  // The total is a ceiling on the file, not on the reader's own marks: a saved video is kept
  // however old it gets, even when the library is already at the ceiling.
  let videos = kept.slice(0, total);
  if (kept.length > total) {
    const holds = kept.filter(v => pinned.has(v.id));
    videos = holds.concat(kept.filter(v => !pinned.has(v.id))).slice(0, Math.max(total, holds.length));
    videos = orderVideos(videos);
  }
  return { videos, added: videos.filter(v => fresh.has(v.id)).length };
}
