import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { adoptLibrary } from '../server/adopt.js';

function dirs(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quiet-adopt-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const from = path.join(root, 'started-here', 'data');
  const to = path.join(root, 'app', 'data');
  fs.mkdirSync(from, { recursive: true });
  return { root, from, to };
}

const writeLibrary = (dir, name = 'youtubecurator.json') =>
  fs.writeFileSync(path.join(dir, name), JSON.stringify({ channels: [{ id: 'UCXuqSBlHAE6Xw-yeJA0Tunw', name: 'Kept' }] }));

test('a library in the folder the app was started from moves beside the app', t => {
  const { from, to } = dirs(t);
  writeLibrary(from);
  fs.writeFileSync(path.join(from, 'positions.json'), '{"aaaaaaaaaaa":120}');
  fs.mkdirSync(path.join(from, 'youtubecurator-backups'));
  fs.writeFileSync(path.join(from, 'youtubecurator-backups', 'youtubecurator-2026-12-01.json'), '{}');

  assert.equal(adoptLibrary(from, to), true);
  assert.equal(fs.existsSync(path.join(to, 'youtubecurator.json')), true);
  assert.equal(fs.existsSync(path.join(to, 'positions.json')), true, 'the playheads come too');
  assert.equal(fs.existsSync(path.join(to, 'youtubecurator-backups')), true, 'and the daily copies');
  assert.equal(fs.existsSync(path.join(from, 'youtubecurator.json')), false, 'moved, not copied, so a reset stays done');
});

test('a library on another disk is copied over, then deleted', t => {
  const { from, to } = dirs(t);
  writeLibrary(from);
  fs.writeFileSync(path.join(from, 'positions.json'), '{"aaaaaaaaaaa":120}');
  fs.mkdirSync(path.join(from, 'youtubecurator-backups'));
  fs.writeFileSync(path.join(from, 'youtubecurator-backups', 'youtubecurator-2026-12-01.json'), '{}');

  // Another disk answers a rename with EXDEV. It is patched here because every folder a test can
  // make sits on this one disk, and the old folder went empty in silence when the rename failed.
  const rename = fs.renameSync;
  fs.renameSync = () => {
    const error = new Error('EXDEV: cross-device link not permitted');
    error.code = 'EXDEV';
    throw error;
  };
  try {
    assert.equal(adoptLibrary(from, to), true);
  } finally {
    fs.renameSync = rename;
  }

  assert.deepEqual(fs.readdirSync(to).sort(), ['positions.json', 'youtubecurator-backups', 'youtubecurator.json']);
  assert.deepEqual(fs.readdirSync(path.join(to, 'youtubecurator-backups')), ['youtubecurator-2026-12-01.json'], 'the daily copies come too');
  assert.deepEqual(fs.readdirSync(from), [], 'the old copies leave once the new ones are written');
});

test('a move that cannot finish says which folder failed, and why', t => {
  const { from, to } = dirs(t);
  writeLibrary(from);

  // The rename fails as it does across disks, and the copy fails too, so the move cannot finish.
  const rename = fs.renameSync;
  const copy = fs.cpSync;
  const warn = console.warn;
  const said = [];
  fs.renameSync = () => { throw new Error('EXDEV: cross-device link not permitted'); };
  fs.cpSync = () => { throw new Error('ENOSPC: no space left on device'); };
  console.warn = line => said.push(String(line));
  let adopted;
  try {
    adopted = adoptLibrary(from, to);
  } finally {
    fs.renameSync = rename;
    fs.cpSync = copy;
    console.warn = warn;
  }

  assert.equal(adopted, false);
  assert.equal(said.length, 1, 'one line, not a repeated alarm');
  assert.ok(said[0].includes(from), 'the line names the folder it could not move: ' + said[0]);
  assert.match(said[0], /no space left on device/);
  assert.equal(fs.existsSync(path.join(from, 'youtubecurator.json')), true, 'the library is still where it was');
});

test('an older library name is a library too', t => {
  const { from, to } = dirs(t);
  writeLibrary(from, 'quiet.json');
  assert.equal(adoptLibrary(from, to), true);
  assert.equal(fs.existsSync(path.join(to, 'quiet.json')), true);
});

test('a library already beside the app wins, and nothing moves', t => {
  const { from, to } = dirs(t);
  writeLibrary(from);
  fs.mkdirSync(to, { recursive: true });
  writeLibrary(to);

  assert.equal(adoptLibrary(from, to), false);
  assert.equal(fs.existsSync(path.join(from, 'youtubecurator.json')), true);
});

test('a start folder with no library is left alone', t => {
  const { from, to } = dirs(t);
  writeLibrary(from, 'notes.json');
  assert.equal(adoptLibrary(from, to), false);
  assert.equal(fs.existsSync(to), false, 'no folder is made for nothing');
});

test('the same folder twice is a no-op', t => {
  const { from } = dirs(t);
  writeLibrary(from);
  assert.equal(adoptLibrary(from, from), false);
  assert.equal(fs.existsSync(path.join(from, 'youtubecurator.json')), true);
});

test('a file the fixed folder already holds is not overwritten', t => {
  const { from, to } = dirs(t);
  writeLibrary(from);
  fs.writeFileSync(path.join(from, 'notes.txt'), 'old');
  fs.mkdirSync(to, { recursive: true });
  fs.writeFileSync(path.join(to, 'notes.txt'), 'new');

  assert.equal(adoptLibrary(from, to), true);
  assert.equal(fs.readFileSync(path.join(to, 'notes.txt'), 'utf8'), 'new');
  assert.equal(fs.existsSync(path.join(to, 'youtubecurator.json')), true);
  assert.equal(fs.existsSync(path.join(from, 'notes.txt')), true, 'a file the fixed folder already has is left where it is');
});
