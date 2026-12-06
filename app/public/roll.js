// The roll's arithmetic, kept away from the player and the page so it can be tested with no
// stream and no browser.

// The card after this one on the screen. "Next" means the next card the reader can see, so a
// search or a channel filter narrows the roll with it — and a card that has left the list has
// no next rather than one found further down.
export function nextInQueue(ids, id) {
  const at = ids.indexOf(id);
  return at >= 0 ? ids[at + 1] || '' : '';
}

// Which card an ended video opens, if any. With the roll on it is the next card down the screen;
// with the roll off, or at the end of the list, nothing opens and the player stays where it is.
export function openAfterEnd({ ids, id, autoRoll }) {
  return autoRoll ? nextInQueue(ids, id) : '';
}
