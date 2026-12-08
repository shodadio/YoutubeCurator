// The playhead is written far more often than anything else in the library changes: every pause,
// every close. Keeping it in its own small file means a bookmark costs one line, not a rewrite of
// every video already stored.
import fs from 'node:fs';
import path from 'node:path';
import { VIDEO_ID } from './common.js';

export const POSITIONS_NAME = 'positions.json';
export const positionsPath = dir => path.join(dir, POSITIONS_NAME);

// { id: seconds }. Anything unreadable is dropped: a bookmark is nice to have, never worth an
// error on the screen.
export function loadPositions(dir) {
  let value;
  try { value = JSON.parse(fs.readFileSync(positionsPath(dir), 'utf8')); }
  catch { return {}; }
  const out = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const [id, seconds] of Object.entries(value)) {
    if (!VIDEO_ID.test(id)) continue;
    if (!Number.isFinite(seconds) || seconds <= 0) continue;
    out[id] = Math.min(86400, Math.round(seconds));
  }
  return out;
}

function write(dir, positions) {
  fs.mkdirSync(dir, { recursive: true });
  const file = positionsPath(dir);
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(positions));
  fs.renameSync(tmp, file);
}

export function savePosition(dir, id, seconds) {
  if (!VIDEO_ID.test(String(id || ''))) return;
  const positions = loadPositions(dir);
  if (seconds > 0) positions[id] = Math.min(86400, Math.round(seconds));
  else delete positions[id];
  write(dir, positions);
}

export function forgetPosition(dir, id) {
  const positions = loadPositions(dir);
  if (!(id in positions)) return;
  delete positions[id];
  write(dir, positions);
}

// One write for a whole screen of them: marking everything watched must not mean a file rewrite
// per video.
export function forgetPositions(dir, ids) {
  const positions = loadPositions(dir);
  let touched = false;
  for (const id of ids) {
    if (id in positions) { delete positions[id]; touched = true; }
  }
  if (touched) write(dir, positions);
}

// Resetting the library is a fresh start, and a bookmark from the library that was erased is not
// part of it.
export function clearPositions(dir) {
  try { fs.rmSync(positionsPath(dir)); } catch { /* nothing to clear */ }
}

// The saved playheads, laid over the videos that are in the library.
export function applyPositions(videos, positions) {
  return videos.map(video => Object.assign({}, video, {
    resume: positions[video.id] || 0
  }));
}
