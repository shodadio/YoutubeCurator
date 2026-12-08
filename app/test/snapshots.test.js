import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { snapshotDaily, snapshotDir, newestSnapshot, dayStamp, SNAPSHOT_KEEP } from '../server/snapshots.js';
import { saveStore, emptyState, storePath } from '../server/store.js';

const copies = dir => {
  try { return fs.readdirSync(snapshotDir(dir)).filter(name => name.startsWith('youtubecurator-')).sort(); }
  catch { return []; }
};

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quiet-snapshots-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('the first save of a day keeps the library as the day found it', t => {
  const dir = tempDir(t);
  fs.writeFileSync(storePath(dir), '{"before":"today"}');

  saveStore(dir, emptyState());

  const kept = copies(dir);
  assert.equal(kept.length, 1);
  assert.match(kept[0], /^youtubecurator-\d{4}-\d{2}-\d{2}\.json$/);
  assert.equal(fs.readFileSync(path.join(snapshotDir(dir), kept[0]), 'utf8'), '{"before":"today"}');
});

// The copy belongs to the reader's day. A UTC stamp would move the boundary into the afternoon for
// anyone west of Greenwich, so the day is taken from the local calendar.
test('the day on a copy is the reader\u2019s own', () => {
  const when = new Date(2026, 4, 6, 23, 30, 0);
  const expected = when.getFullYear() + '-' +
    String(when.getMonth() + 1).padStart(2, '0') + '-' +
    String(when.getDate()).padStart(2, '0');
  assert.equal(dayStamp(when), expected);
  assert.equal(dayStamp(new Date(2026, 4, 6, 0, 30, 0)), '2026-05-06', 'just after midnight is that day');
});

test('a second save on the same day does not overwrite the morning copy', t => {
  const dir = tempDir(t);
  const data = emptyState();
  // Nothing on disk yet: there is nothing to keep, and a copy of nothing is not a copy.
  saveStore(dir, data);
  assert.equal(copies(dir).length, 0);

  saveStore(dir, data);
  const first = copies(dir)[0];
  const before = fs.readFileSync(path.join(snapshotDir(dir), first), 'utf8');

  data.settings.autoRoll = true;
  saveStore(dir, data);
  assert.deepEqual(copies(dir), [first]);
  assert.equal(fs.readFileSync(path.join(snapshotDir(dir), first), 'utf8'), before);
});

test('only the last seven copies are kept', t => {
  const dir = tempDir(t);
  fs.mkdirSync(snapshotDir(dir), { recursive: true });
  for (let day = 1; day <= 10; day += 1) {
    const name = 'youtubecurator-2026-11-' + String(day).padStart(2, '0') + '.json';
    fs.writeFileSync(path.join(snapshotDir(dir), name), '{}');
  }
  fs.writeFileSync(storePath(dir), '{}');

  snapshotDaily(dir, storePath(dir), new Date('2026-11-11T09:00:00Z'));

  const kept = copies(dir);
  assert.equal(kept.length, SNAPSHOT_KEEP);
  assert.equal(kept.includes('youtubecurator-2026-11-11.json'), true, 'today is kept');
  assert.equal(kept.includes('youtubecurator-2026-11-01.json'), false, 'the oldest are dropped');
});

test('a file that is not one of the copies is left alone', t => {
  const dir = tempDir(t);
  fs.mkdirSync(snapshotDir(dir), { recursive: true });
  fs.writeFileSync(path.join(snapshotDir(dir), 'notes.txt'), 'keep me');
  saveStore(dir, emptyState());
  assert.equal(fs.existsSync(path.join(snapshotDir(dir), 'notes.txt')), true);
});

test('the newest copy is the one offered back', t => {
  const dir = tempDir(t);
  assert.equal(newestSnapshot(dir), null, 'no folder, nothing to offer');

  fs.mkdirSync(snapshotDir(dir), { recursive: true });
  fs.writeFileSync(path.join(snapshotDir(dir), 'youtubecurator-2026-11-08.json'), '{}');
  fs.writeFileSync(path.join(snapshotDir(dir), 'youtubecurator-2026-11-10.json'), '{}');
  fs.writeFileSync(path.join(snapshotDir(dir), 'notes.txt'), 'not a copy');

  assert.equal(newestSnapshot(dir).name, 'youtubecurator-2026-11-10.json');
});

// The folder was named after the old app name; the copies in it are still copies.
test('copies kept under the old name are found and offered back', t => {
  const dir = tempDir(t);
  const older = path.join(dir, 'quiet-backups');
  fs.mkdirSync(older, { recursive: true });
  fs.writeFileSync(path.join(older, 'quiet-2026-11-09.json'), '{}');

  assert.equal(newestSnapshot(dir).name, 'quiet-2026-11-09.json');
  assert.equal(fs.existsSync(older), false, 'the folder moved to its new name');
});

// A folder that cannot be renamed still holds the copies: they are read where they are instead of
// reported as missing, and the reason travels with them so Settings can say why.
test('copies that cannot be moved are still found, and say why', t => {
  const dir = tempDir(t);
  const older = path.join(dir, 'quiet-backups');
  fs.mkdirSync(older, { recursive: true });
  fs.writeFileSync(path.join(older, 'quiet-2026-11-09.json'), '{}');
  t.mock.method(fs, 'renameSync', () => {
    throw Object.assign(new Error('EACCES: permission denied, rename'), { code: 'EACCES' });
  });

  const newest = newestSnapshot(dir);
  assert.equal(newest.name, 'quiet-2026-11-09.json', 'the copy is offered from where it stayed');
  assert.match(newest.notice, /could not be moved/);
  assert.match(newest.notice, /permission denied/);
  assert.equal(fs.existsSync(older), true, 'and the folder is left where it was');
});
