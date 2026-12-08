// A copy of the library beside it, one per day, seven deep.
//
// The copy is taken before the first change of a day, so it holds the library as that day found
// it. That makes it the one thing "reset to factory settings" cannot take: whatever happens
// afterwards, the library from the start of the day is still a file on the disk.
import fs from 'node:fs';
import path from 'node:path';

export const SNAPSHOT_DIR = 'youtubecurator-backups';
export const SNAPSHOT_KEEP = 7;
// Copies taken before the rename keep the old folder and file names, and are still read.
const LEGACY_DIR = 'quiet-backups';
const NAME = /^(?:quiet|youtubecurator)-\d{4}-\d{2}-\d{2}\.json$/;

export const snapshotDir = dir => path.join(dir, SNAPSHOT_DIR);

// The folder carried the old app name, as the library did. It is moved into place once, and when
// the move is refused the copies are read where they are instead of reported as missing.
function adoptLegacyFolder(dir) {
  const folder = snapshotDir(dir);
  const older = path.join(dir, LEGACY_DIR);
  try {
    if (!fs.existsSync(folder) && fs.existsSync(older)) fs.renameSync(older, folder);
    return { folder };
  } catch (error) {
    return {
      folder: older,
      notice: 'The daily copies could not be moved to ' + SNAPSHOT_DIR + '/ (' + error.message +
        '), so they are being read as ' + LEGACY_DIR + '/.'
    };
  }
}

// The day a copy belongs to is the reader's day, not UTC's: west of Greenwich a UTC stamp would
// make "the start of the day" land in the middle of the afternoon.
export function dayStamp(now = new Date()) {
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return now.getFullYear() + '-' + month + '-' + day;
}

// One per day, and never twice: the second save of the day must not overwrite the state the
// day started with. Returns the file it kept, or '' when there was nothing to copy.
export function snapshotDaily(dir, file, now = new Date()) {
  if (!fs.existsSync(file)) return '';
  // A folder that stayed under its old name keeps the new copies too, so they stay together.
  const { folder } = adoptLegacyFolder(dir);
  const target = path.join(folder, 'youtubecurator-' + dayStamp(now) + '.json');
  if (!fs.existsSync(target)) {
    fs.mkdirSync(folder, { recursive: true });
    try { fs.copyFileSync(file, target); } catch { return ''; }
  }
  prune(folder);
  return target;
}

// The newest copy on disk, or null. Parsing is the caller's job: this module owns the folder, not
// the shape of a library.
export function newestSnapshot(dir) {
  const { folder, notice } = adoptLegacyFolder(dir);
  let names;
  try { names = fs.readdirSync(folder).filter(name => NAME.test(name)).sort(); }
  catch { return null; }
  const name = names[names.length - 1];
  // `notice` is why the folder stayed where it is; it is empty when nothing was refused.
  return name ? { name, file: path.join(folder, name), notice: notice || '' } : null;
}

// Oldest first by name, which sorts as a date. A copy that cannot be removed is left alone:
// a full folder is a nuisance, and a failed save is worse.
function prune(folder, keep = SNAPSHOT_KEEP) {
  let names;
  try { names = fs.readdirSync(folder).filter(name => NAME.test(name)).sort(); }
  catch { return; }
  for (const name of names.slice(0, Math.max(0, names.length - keep))) {
    try { fs.rmSync(path.join(folder, name)); } catch { /* left for next time */ }
  }
}
