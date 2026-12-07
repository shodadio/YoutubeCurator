// The roll's arithmetic, kept away from the player and the page so it can be tested with no
// stream and no browser.

// The card after this one on the screen. "Next" means the next card the reader can see, so a
// search or a channel filter narrows the roll with it — and a card that has left the list has
// no next rather than one found further down.
export function nextInQueue(ids, id) {
  const at = ids.indexOf(id);
  return at >= 0 ? ids[at + 1] || '' : '';
}

// Which card an ended video opens, if any. The roll walks the cards on screen first; when that
// list runs out it keeps going through the rest of the library, newest first, skipping anything
// already watched. So it stops when the reader stops it or nothing unwatched is left — not when
// the current screen happens to have run out of cards (New shows one per channel).
export function rollTarget({ queueIds, libraryIds, watchedIds, id, autoRoll }) {
  if (!autoRoll) return '';

  const onScreen = nextInQueue(queueIds, id);
  if (onScreen) return onScreen;

  const at = libraryIds.indexOf(id);
  for (let i = at >= 0 ? at + 1 : 0; i < libraryIds.length; i += 1) {
    const candidate = libraryIds[i];
    if (candidate !== id && !watchedIds.includes(candidate)) return candidate;
  }
  return '';
}
