// { app, version, exportedAt, data } — the same envelope as Thenewscurator. Validation is
// deliberately strict: a half-understood file is refused rather than merged, so a restore can
// never silently drop part of a library.
import { normalise } from './store.js';

export const BACKUP_APP = 'youtubecurator';
// A backup exported under the old app name still restores: the name changed, the shape did not.
const PREVIOUS_APP = 'quiet';
// Version 2 adds the saved mark. An older build refuses a version 2 file rather than
// restoring it and dropping every save it cannot read.
export const BACKUP_VERSION = 2;

export function buildBackup(data, now = new Date()) {
  return {
    app: BACKUP_APP,
    version: BACKUP_VERSION,
    exportedAt: now.toISOString(),
    data: {
      channels: data.channels.map(c => ({
        id: c.id, name: c.name, handle: c.handle,
        snoozedUntil: typeof c.snoozedUntil === 'string' ? c.snoozedUntil : ''
      })),
      videos: data.videos.map(v => ({
        id: v.id, ch: v.ch, title: v.title, published: v.published,
        // The peek travels with the copy; a build that does not know it drops the field.
        desc: typeof v.desc === 'string' ? v.desc : '',
        watched: v.watched === true, saved: v.saved === true,
        // The date is a nicety, not a requirement: a copy from a build that had no date still
        // restores, and reads as undated.
        watchedAt: typeof v.watchedAt === 'string' ? v.watchedAt : '',
        resume: Number.isFinite(v.resume) ? v.resume : 0
      })),
      settings: Object.assign({}, data.settings)
    }
  };
}

export function readBackup(text) {
  let value;
  try { value = JSON.parse(text); }
  catch { return { ok: false, error: 'That file is not valid JSON, so it is not a YoutubeCurator backup.' }; }

  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, error: 'That file is not a YoutubeCurator backup.' };
  }
  if (value.app !== BACKUP_APP && value.app !== PREVIOUS_APP) {
    return { ok: false, error: 'That file was not written by YoutubeCurator.' };
  }

  const version = typeof value.version === 'number' ? value.version : NaN;
  if (!Number.isFinite(version) || version < 1) {
    return { ok: false, error: 'That backup does not say which version wrote it.' };
  }
  if (version > BACKUP_VERSION) {
    return { ok: false, error: 'That backup was written by a newer version of YoutubeCurator. Update the app, then restore it.' };
  }

  const data = value.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, error: 'That backup carries no library to restore.' };
  }
  if (!Array.isArray(data.channels) || !Array.isArray(data.videos)) {
    return { ok: false, error: 'That backup carries no roster to restore.' };
  }

  // The shared normaliser rejects bad rows, so a damaged file must be caught here rather than
  // quietly restored with entries missing.
  const cleaned = normalise({
    channels: data.channels,
    videos: data.videos,
    settings: data.settings,
    meta: { lastChecked: '', feedErrors: [] }
  });
  if (cleaned.channels.length !== data.channels.length) {
    return { ok: false, error: 'The backup\u2019s channel list is damaged, so the file was not restored.' };
  }
  if (cleaned.videos.length !== data.videos.length) {
    return { ok: false, error: 'The backup\u2019s video list is damaged, so the file was not restored.' };
  }
  if (!cleaned.channels.length && !cleaned.videos.length) {
    return { ok: false, error: 'That backup holds no roster and no videos.' };
  }

  const exportedAt = typeof value.exportedAt === 'string' ? Date.parse(value.exportedAt) : NaN;
  return { ok: true, data: cleaned, exportedAt: Number.isFinite(exportedAt) ? exportedAt : 0 };
}
