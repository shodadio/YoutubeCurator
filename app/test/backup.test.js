import test from 'node:test';
import assert from 'node:assert/strict';
import { buildBackup, readBackup } from '../server/backup.js';
import { emptyState } from '../server/store.js';

const A = 'UCXuqSBlHAE6Xw-yeJA0Tunw';

function library() {
  const data = emptyState();
  data.channels = [{ id: A, name: 'Linus Tech Tips', handle: '' }];
  data.videos = [{
    id: 'aaaaaaaaaaa', ch: A, title: 'A video', published: '2026-12-05T18:00:00.000Z',
    watched: true, saved: true, resume: 317
  }];
  return data;
}

test('export writes the envelope and a round trip restores it', () => {
  const text = JSON.stringify(buildBackup(library(), new Date('2026-12-06T10:00:00Z')));
  const parsed = JSON.parse(text);
  assert.equal(parsed.app, 'youtubecurator');
  assert.equal(parsed.version, 2);
  assert.equal(parsed.exportedAt, '2026-12-06T10:00:00.000Z');

  const read = readBackup(text);
  assert.equal(read.ok, true);
  assert.equal(read.data.channels.length, 1);
  assert.equal(read.data.videos[0].watched, true);
  assert.equal(read.data.videos[0].saved, true);
  assert.equal(read.data.videos[0].resume, 317, 'where you stopped travels with the copy');
  assert.equal(read.exportedAt, Date.parse('2026-12-06T10:00:00Z'));
});

test('refuses files it does not understand', () => {
  assert.match(readBackup('not json').error, /not valid JSON/);
  assert.match(readBackup('[]').error, /not a YoutubeCurator backup/);
  assert.match(readBackup(JSON.stringify({ app: 'other' })).error, /not written by YoutubeCurator/);
  assert.match(readBackup(JSON.stringify({ app: 'youtubecurator', version: 3, data: {} })).error, /newer version/);
  assert.match(readBackup(JSON.stringify({ app: 'youtubecurator', version: 1 })).error, /no library/);
  assert.match(readBackup(JSON.stringify({ app: 'youtubecurator', version: 1, data: { channels: 'x', videos: [] } })).error, /no roster/);
});

// The name changed; the file a reader exported before it did not, so it still comes back.
test('a backup exported under the old name still restores', () => {
  const backup = buildBackup(library());
  backup.app = 'quiet';
  const read = readBackup(JSON.stringify(backup));
  assert.equal(read.ok, true);
  assert.equal(read.data.videos[0].saved, true);
});

test('a damaged row refuses the whole file rather than dropping it', () => {
  const backup = buildBackup(library());
  backup.data.channels.push({ id: 'not-a-channel', name: 'Broken' });
  assert.match(readBackup(JSON.stringify(backup)).error, /channel list is damaged/);

  const backup2 = buildBackup(library());
  backup2.data.videos.push({ id: 'bad', ch: A, title: 'Broken' });
  assert.match(readBackup(JSON.stringify(backup2)).error, /video list is damaged/);
});

test('an empty backup is refused', () => {
  const backup = buildBackup(emptyState());
  assert.match(readBackup(JSON.stringify(backup)).error, /holds no roster and no videos/);
});

test('a backup with no exportedAt still restores', () => {
  const backup = buildBackup(library());
  delete backup.exportedAt;
  const read = readBackup(JSON.stringify(backup));
  assert.equal(read.ok, true);
  assert.equal(read.exportedAt, 0);
});
