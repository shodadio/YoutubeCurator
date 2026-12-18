// The day a daily copy belongs to is in its file name. Copies taken before the rename keep the
// old short name, and copies since carry the longer one, so the day is found in the name rather
// than cut at a position: a position that fits one name reads the wrong day from the other, and
// the one safety net against a reset ends up unable to say when it was taken.
const DAY = /\d{4}-\d{2}-\d{2}/;

// Noon, so a time zone's offset cannot move the day to the one before or after.
function dayOf(name) {
  const found = DAY.exec(String(name || ''));
  if (!found) return null;
  const date = new Date(found[0] + 'T12:00:00');
  return Number.isNaN(date.getTime()) ? null : date;
}

// The day in words, as Settings names it in the confirm. A copy whose name carries no day, or a
// day that is not a real one, says so instead of naming the wrong day.
export function snapshotDay(name) {
  const date = dayOf(name);
  return date
    ? date.toLocaleDateString(undefined, { day: 'numeric', month: 'long' })
    : 'that day';
}

// How far back a copy goes, in days: a safety net nobody has refreshed for a week should say so
// before the button is pressed, not after.
export function snapshotWhen(name, now = new Date()) {
  const date = dayOf(name);
  if (!date) return 'an undated day';
  const noon = new Date(now);
  noon.setHours(12, 0, 0, 0);
  const days = Math.round((noon - date) / 86400000);
  if (days <= 0) return 'today';
  if (days === 1) return 'yesterday';
  return days + ' days ago';
}
