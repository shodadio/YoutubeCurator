import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// The browser files were the one part of the app no check looked at, and every recent defect was
// there. A syntax check per file is nearly free; importing the two modules that are plain
// JavaScript checks they still load with nothing to draw into.
const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const scripts = fs.readdirSync(PUBLIC).filter(name => name.endsWith('.js')).sort();

test('every script the page is sent parses', () => {
  assert.ok(scripts.length >= 3, 'the screens, the player and the roll are there');
  for (const name of scripts) {
    const result = spawnSync(process.execPath, ['--check', path.join(PUBLIC, name)], { encoding: 'utf8' });
    assert.equal(result.status, 0, name + ': ' + String(result.stderr || '').split('\n')[0]);
  }
});

test('the player and the roll load with no page to draw into', async () => {
  const player = await import(path.join(PUBLIC, 'player.js'));
  assert.equal(typeof player.createPlayer, 'function');
  assert.ok(Array.isArray(player.PIPED_FALLBACK));

  const roll = await import(path.join(PUBLIC, 'roll.js'));
  assert.equal(typeof roll.rollTarget, 'function');
});

// The copy has to run before the app reads the library, or it is put back after the app has already
// drawn an empty one.
test('the page loads the copy before the app', () => {
  const page = fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8');
  const copy = page.indexOf('/library-copy.js');
  const app = page.indexOf('/app.js');
  assert.ok(copy > -1, 'the copy script is on the page');
  assert.ok(app > copy, 'and it is loaded first');
});

test('the install manifest names the app and its pictures', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(PUBLIC, 'manifest.webmanifest'), 'utf8'));
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.start_url, '/');
  for (const icon of manifest.icons) {
    assert.equal(fs.existsSync(path.join(PUBLIC, icon.src.replace(/^\//, ''))), true, icon.src);
  }
  const page = fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8');
  assert.match(page, /rel="manifest"/, 'the page points at it');
});

// A copy made before the rename carries the short name, and a copy made since carries the long
// one. Both have to name the same day: the day's copy is the only way back from a reset, so it
// cannot be the one thing that cannot say when it was taken.
test('a daily copy names the day its file carries, under either name', async () => {
  const { snapshotDay, snapshotWhen } = await import(path.join(PUBLIC, 'snapshot-name.js'));
  const now = new Date(2026, 11, 11, 9, 0, 0);

  assert.equal(snapshotWhen('youtubecurator-2026-12-09.json', now), '2 days ago');
  assert.equal(snapshotWhen('quiet-2026-12-09.json', now), '2 days ago');
  assert.equal(snapshotWhen('youtubecurator-2026-12-11.json', now), 'today');
  assert.equal(snapshotWhen('quiet-2026-12-10.json', now), 'yesterday');
  assert.equal(snapshotWhen('notes.txt', now), 'an undated day');

  assert.equal(snapshotDay('youtubecurator-2026-12-09.json'), snapshotDay('quiet-2026-12-09.json'));
  assert.notEqual(snapshotDay('youtubecurator-2026-12-09.json'), 'that day');
  assert.equal(snapshotDay('notes.txt'), 'that day');
});

// An installed icon opens without the server: the page and its files are kept in the browser's
// cache by a service worker. The library is the server's to answer, so a kept copy of it would be
// a library from another day.
test('the install keeps the shell offline and leaves the library to the server', () => {
  const worker = fs.readFileSync(path.join(PUBLIC, 'sw.js'), 'utf8');
  assert.match(worker, /\/api\//, 'the library is left to the server');
  assert.match(worker, /caches\.open/, 'the shell is kept in the cache');
  const app = fs.readFileSync(path.join(PUBLIC, 'app.js'), 'utf8');
  assert.match(app, /serviceWorker\.register\('\/sw\.js'\)/, 'the page registers the worker');
});

// A long video should not put the phone to sleep. The page holds the screen awake while a
// video plays, and asks again when the page returns from the background.
test('a playing video keeps the screen awake', () => {
  const player = fs.readFileSync(path.join(PUBLIC, 'player.js'), 'utf8');
  assert.match(player, /navigator\.wakeLock\.request\('screen'\)/, 'the screen lock is asked for');
  assert.match(player, /visibilitychange/, 'the lock is asked for again on return');
});

// One family for the whole app, self-hosted so it still shows with no network.
test('the whole app uses one self-hosted family', () => {
  const css = fs.readFileSync(path.join(PUBLIC, 'app.css'), 'utf8');
  assert.match(css, /font-family:'Inter'/, 'Inter is self-hosted');
  assert.match(css, /--sans:'Inter'/, 'the app uses Inter');
  assert.match(css, /--display:'Inter'/, 'the panels use Inter');
  const page = fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8');
  assert.match(page, /rel="preload" href="\/fonts\/InterVariable\.woff2"/, 'the page preloads it');
  const worker = fs.readFileSync(path.join(PUBLIC, 'sw.js'), 'utf8');
  assert.match(worker, /\/fonts\/InterVariable\.woff2/, 'the offline shell keeps it');
});
