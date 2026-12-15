import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalise, emptyState, mergeVideos, loadStore, saveStore, storePath } from '../server/store.js';

const A = 'UCXuqSBlHAE6Xw-yeJA0Tunw';
const B = 'UCBJycsmduvYEL83R_U4JriQ';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quiet-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function video(id, ch, published) {
  return { id, ch, title: 'Video ' + id, published, watched: false };
}

test('a missing store is an empty one, not an error', t => {
  const dir = tempDir(t) + '/nothing-here';
  const { data, fresh } = loadStore(dir);
  assert.equal(fresh, true);
  assert.deepEqual(data.channels, []);
});

test('the store round-trips through disk', t => {
  const dir = tempDir(t);
  const data = emptyState();
  data.channels = [{ id: A, name: 'Linus Tech Tips', handle: '@LinusTechTips' }];
  data.videos = [video('aaaaaaaaaaa', A, '2026-12-05T18:00:00.000Z')];
  data.settings.hideWatched = false;
  saveStore(dir, data);
  assert.equal(loadStore(dir).data.videos.length, 1);
  assert.equal(loadStore(dir).data.channels[0].name, 'Linus Tech Tips');
  assert.equal(loadStore(dir).data.settings.hideWatched, false);
});

// The library file was named after the old app name. Nobody should lose a library to a rename.
test('a library written under the old file name is picked up and moved into place', t => {
  const dir = tempDir(t);
  const older = path.join(dir, 'quiet.json');
  fs.writeFileSync(older, JSON.stringify({ channels: [{ id: A, name: 'Kept Channel' }], videos: [] }));

  const { data } = loadStore(dir);
  assert.equal(data.channels.length, 1);
  assert.equal(data.channels[0].name, 'Kept Channel');
  assert.equal(fs.existsSync(storePath(dir)), true, 'the library is under the new name');
  assert.equal(fs.existsSync(older), false, 'and not left behind beside it');
});

// A move that is refused must not open an empty library: the old file is read where it is, and the
// reader is told why it stayed.
test('a library that cannot be moved is still read, and says why', t => {
  const dir = tempDir(t);
  const older = path.join(dir, 'quiet.json');
  fs.writeFileSync(older, JSON.stringify({ channels: [{ id: A, name: 'Kept Channel' }], videos: [] }));
  t.mock.method(fs, 'renameSync', () => {
    throw Object.assign(new Error('EACCES: permission denied, rename'), { code: 'EACCES' });
  });

  const { data, notice } = loadStore(dir);
  assert.equal(data.channels.length, 1, 'the library is opened, not replaced by an empty one');
  assert.equal(data.channels[0].name, 'Kept Channel');
  assert.match(notice, /could not be moved/);
  assert.match(notice, /permission denied/);
  assert.equal(fs.existsSync(older), true, 'and it is left where it was');
});

test('a damaged store is set aside rather than silently replaced', t => {
  const dir = tempDir(t);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(storePath(dir), '{ this is not json');
  const { data, error } = loadStore(dir);
  assert.deepEqual(data.channels, []);
  assert.match(error, /set aside/);
  const aside = fs.readdirSync(dir).filter(name => name.includes('corrupt'));
  assert.equal(aside.length, 1);
});

test('bad rows are dropped instead of becoming broken screen entries', () => {
  const cleaned = normalise({
    channels: [{ id: 'nope' }, { id: A, name: 'Good' }, { id: A, name: 'Duplicate' }],
    videos: [{ id: 'short' }, { id: 'aaaaaaaaaaa', ch: A, title: 'Fine', published: '2026-12-05T18:00:00Z' }],
    settings: { player: 'vimeo', pipedApi: '!!!', hideWatched: 'yes', autoRoll: 1, posters: 'no' },
    meta: {}
  });
  assert.equal(cleaned.channels.length, 1);
  assert.equal(cleaned.videos.length, 1);
  assert.equal(cleaned.settings.player, 'youtube');
  assert.equal(cleaned.settings.pipedApi, 'api.piped.private.coffee');
  assert.equal(cleaned.settings.hideWatched, true);
  assert.equal(cleaned.settings.autoRoll, false);
  assert.equal(cleaned.settings.posters, true);
});

test('merging keeps watched marks and counts only genuinely new videos', () => {
  const existing = [video('aaaaaaaaaaa', A, '2026-12-01T00:00:00.000Z')];
  existing[0].watched = true;
  const incoming = [
    video('aaaaaaaaaaa', A, '2026-12-01T00:00:00.000Z'),
    video('bbbbbbbbbbb', A, '2026-12-05T00:00:00.000Z')
  ];
  const merged = mergeVideos(existing, incoming);
  assert.equal(merged.added, 1);
  assert.equal(merged.videos.length, 2);
  assert.equal(merged.videos.find(v => v.id === 'aaaaaaaaaaa').watched, true);
  assert.equal(merged.videos[0].id, 'bbbbbbbbbbb', 'newest first');
});

test('a channel keeps at most its newest fifteen', () => {
  const incoming = Array.from({ length: 20 }, (_, i) =>
    video('a' + String(i).padStart(10, '0'), A, new Date(Date.UTC(2026, 11, 1 + i)).toISOString()));
  const merged = mergeVideos([], incoming);
  assert.equal(merged.videos.length, 15);
  assert.equal(merged.videos[0].id, 'a0000000019', 'the newest fifteen are kept');
  assert.equal(merged.videos.some(v => v.id === 'a0000000000'), false, 'the oldest five are dropped');
});

test('added counts the videos actually kept, not everything offered', () => {
  const incoming = Array.from({ length: 20 }, (_, i) =>
    video('a' + String(i).padStart(10, '0'), A, new Date(Date.UTC(2026, 11, 1 + i)).toISOString()));
  const merged = mergeVideos([], incoming);
  assert.equal(merged.videos.length, 15);
  assert.equal(merged.added, 15, 'the five dropped at the cap are not reported as added');
});

test('two channels are capped separately', () => {
  const make = (ch, prefix) => Array.from({ length: 20 }, (_, i) =>
    video(prefix + String(i).padStart(10, '0'), ch, new Date(Date.UTC(2026, 11, 1 + i)).toISOString()));
  const merged = mergeVideos([], make(A, 'a').concat(make(B, 'b')));
  assert.equal(merged.videos.filter(v => v.ch === A).length, 15);
  assert.equal(merged.videos.filter(v => v.ch === B).length, 15);
});

test('a saved mark survives the store and a check, and new videos start unsaved', () => {
  const cleaned = normalise({
    videos: [{ id: 'aaaaaaaaaaa', ch: A, title: 'Kept', published: '2026-12-05T18:00:00Z', saved: true }]
  });
  assert.equal(cleaned.videos[0].saved, true);

  const merged = mergeVideos(cleaned.videos, [video('aaaaaaaaaaa', A, '2026-12-05T18:00:00.000Z')]);
  assert.equal(merged.videos[0].saved, true, 'a feed check must not lose what was saved');

  const fresh = mergeVideos([], [video('bbbbbbbbbbb', A, '2026-12-06T00:00:00.000Z')]);
  assert.equal(fresh.videos[0].saved, false);
});

test('a saved video outlives the channel cap and does not use up a slot', () => {
  const existing = Array.from({ length: 15 }, (_, i) =>
    video('a' + String(i).padStart(10, '0'), A, new Date(Date.UTC(2026, 10, 1 + i)).toISOString()));
  existing[0].saved = true;
  const incoming = Array.from({ length: 15 }, (_, i) =>
    video('b' + String(i).padStart(10, '0'), A, new Date(Date.UTC(2026, 11, 1 + i)).toISOString()));

  const merged = mergeVideos(existing, incoming);
  assert.equal(merged.videos.some(v => v.id === 'a0000000000'), true, 'the saved video is kept');
  assert.equal(merged.videos.filter(v => v.ch === A).length, 16, 'fifteen newest plus the save');
});

test('a saved video survives the library ceiling, not only its channel cap', () => {
  const existing = Array.from({ length: 4 }, (_, i) =>
    video('a' + String(i).padStart(10, '0'), A, new Date(Date.UTC(2026, 10, 1 + i)).toISOString()));
  existing[0].saved = true;
  const incoming = Array.from({ length: 4 }, (_, i) =>
    video('b' + String(i).padStart(10, '0'), A, new Date(Date.UTC(2026, 11, 1 + i)).toISOString()));

  // A ceiling small enough to reach in a test: the save is inside it, and the newest of the rest
  // fill it up. Without the fix the save is dropped as the oldest row.
  const merged = mergeVideos(existing, incoming, { perChannel: 15, total: 3 });
  assert.equal(merged.videos.length, 3);
  assert.equal(merged.videos.some(v => v.id === 'a0000000000'), true, 'the saved video is kept');
});

test('a playhead bookmark survives the store and a check, and new videos start at zero', () => {
  const cleaned = normalise({
    videos: [{ id: 'aaaaaaaaaaa', ch: A, title: 'Long one', published: '2026-12-05T18:00:00Z', resume: 317 }]
  });
  assert.equal(cleaned.videos[0].resume, 317);

  const merged = mergeVideos(cleaned.videos, [video('aaaaaaaaaaa', A, '2026-12-05T18:00:00.000Z')]);
  assert.equal(merged.videos[0].resume, 317, 'a feed check must not lose where you stopped');

  const fresh = mergeVideos([], [video('bbbbbbbbbbb', A, '2026-12-06T00:00:00.000Z')]);
  assert.equal(fresh.videos[0].resume, 0);
});

test('a peek under the title survives a check and is kept brief', () => {
  const cleaned = normalise({
    videos: [{
      id: 'aaaaaaaaaaa', ch: A, title: 'Long one', desc: '  What  it is\nabout  ',
      published: '2026-12-05T18:00:00Z'
    }]
  });
  assert.equal(cleaned.videos[0].desc, 'What it is about');

  const merged = mergeVideos(cleaned.videos, [video('aaaaaaaaaaa', A, '2026-12-05T18:00:00.000Z')]);
  assert.equal(merged.videos[0].desc, 'What it is about', 'a feed with no description must not blank the peek');

  const capped = normalise({
    videos: [{
      id: 'bbbbbbbbbbb', ch: A, title: 'Longer', desc: 'a '.repeat(400),
      published: '2026-12-06T18:00:00Z'
    }]
  });
  assert.ok(capped.videos[0].desc.length <= 240, 'the peek is capped');
});

test('a playhead out of range is pulled back into one day', () => {
  const cleaned = normalise({
    videos: [
      { id: 'aaaaaaaaaaa', ch: A, title: 'High', published: '2026-12-05T18:00:00Z', resume: 999999 },
      { id: 'bbbbbbbbbbb', ch: A, title: 'Low', published: '2026-12-05T18:00:00Z', resume: -5 },
      { id: 'ccccccccccc', ch: A, title: 'Odd', published: '2026-12-05T18:00:00Z', resume: '11' }
    ]
  });
  assert.equal(cleaned.videos.find(v => v.title === 'High').resume, 86400);
  assert.equal(cleaned.videos.find(v => v.title === 'Low').resume, 0);
  assert.equal(cleaned.videos.find(v => v.title === 'Odd').resume, 0);
});
