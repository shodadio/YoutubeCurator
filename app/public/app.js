import { createPlayer, PIPED_FALLBACK } from './player.js';
import { rollTarget } from './roll.js';
import { snapshotDay, snapshotWhen } from './snapshot-name.js';

const $ = selector => document.querySelector(selector);
const esc = value => String(value).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
// The wheel checks every fifteen minutes while New or All is on screen, and never in the
// background. A tap checks at once and starts the countdown again.
const REFRESH_EVERY = 15 * 60 * 1000;
const WHEEL_LEN = 2 * Math.PI * 11;

const state = {
  tab: 'new',
  q: '',
  ch: null,
  sheet: false,
  sheetQ: '',
  // The More menu: the video whose ⋮ was pressed, and where the menu hangs from it.
  menu: null,
  open: null,
  data: null,
  meta: {},
  checking: false,
  progress: { done: 0, total: 0 },
  refreshAt: 0,
  notice: '',
  error: '',
  pendingRestore: null,
  pendingReset: false,
  pendingSnapshot: false,
  prevTab: 'new',
  player: null,
  playNext: false,
  // How much of All is on screen. The two filters above it are the watched setting the
  // Settings switch shares, and the sort order that lives only here.
  showCount: 120,
  oldestFirst: false,
  // The filter over the roster in Settings: one visit only, like a search box on the other screens.
  rosterQ: ''
};

// ---------- talking to the server ----------
// A page kept offline opens without the server: "Failed to fetch" is a browser's word, not one a
// person can act on, so it says what happened and what to start.
const NOT_ANSWERING = 'YoutubeCurator\u2019s server is not answering. Start it on the computer that ' +
  'holds the library, then reload.';

async function api(path, { method = 'GET', body } = {}) {
  // The server only takes JSON, which is also what keeps another site from posting to it.
  let res;
  try {
    res = await fetch(path, {
      method,
      headers: method === 'GET' ? undefined : { 'content-type': 'application/json' },
      body: method === 'GET' ? undefined : JSON.stringify(body || {})
    });
  } catch { throw new Error(NOT_ANSWERING); }
  let payload = {};
  try { payload = await res.json(); } catch { /* an empty body is fine */ }
  if (!res.ok) {
    const error = new Error(payload.error || 'The server answered ' + res.status + '.');
    error.status = res.status;
    throw error;
  }
  return payload;
}

// The startup check is the one request worth watching, so it answers in lines: one as each feed
// comes back, then the finished library. No polling — the page only reads what the server is
// already sending, and the same request still works in one piece for anything that asks plainly.
async function apiStream(path, onProgress, body) {
  let res;
  try {
    res = await fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/x-ndjson' },
      body: JSON.stringify(body || {})
    });
  } catch { throw new Error(NOT_ANSWERING); }
  if (!res.ok) throw new Error('The server answered ' + res.status + '.');
  if (!res.body) throw new Error('This browser cannot read the answer while it arrives.');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let answer = null;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.value) buffer += decoder.decode(chunk.value, { stream: true });
    let cut = buffer.indexOf('\n');
    while (cut >= 0) {
      const line = buffer.slice(0, cut).trim();
      buffer = buffer.slice(cut + 1);
      cut = buffer.indexOf('\n');
      if (!line) continue;
      const message = JSON.parse(line);
      if (message.progress) onProgress(message.progress);
      else if (message.error) throw new Error(message.error);
      else answer = message;
    }
    if (chunk.done) break;
  }
  if (!answer) throw new Error('The check ended without an answer.');
  return answer;
}

// ---------- small helpers ----------
function relTime(iso) {
  if (!iso) return 'undated';
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) return 'undated';
  const minutes = Math.round((Date.now() - then) / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return minutes + 'm';
  const hours = Math.round(minutes / 60);
  if (hours < 24) return hours + 'h';
  const days = Math.round(hours / 24);
  if (days < 7) return days + 'd';
  return new Date(then).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

// "just now ago" is the kind of sentence a concatenation writes and a person never says.
function ago(iso) {
  const text = relTime(iso);
  return text === 'just now' || text === 'undated' ? text : text + ' ago';
}

function dayKey(iso) {
  const date = iso ? new Date(iso) : null;
  return date && !Number.isNaN(date.getTime()) ? date.toDateString() : 'undated';
}

// Three headings instead of one per date: a fortnight of videos made twenty-two headings and
// pushed rows off the screen. Each row still carries its own age, so no date is lost.
function dayLabel(key) {
  if (key === 'undated') return 'Undated';
  const date = new Date(key);
  if (date.toDateString() === new Date().toDateString()) return 'Today';
  if (date.toDateString() === new Date(Date.now() - 864e5).toDateString()) return 'Yesterday';
  return 'Earlier';
}

function dayList(videos) {
  let lastLabel = null;
  let body = '';
  for (const video of videos) {
    const label = dayLabel(dayKey(video.published));
    if (label !== lastLabel) {
      body += '<div class="day"><span>' + label + '</span></div>';
      lastLabel = label;
    }
    body += cardHTML(video);
  }
  return body;
}

const chanOf = id => state.data.channels.find(c => c.id === id);

function thumbStyle(channelId) {
  const index = Math.max(0, state.data.channels.findIndex(c => c.id === channelId));
  const hue = (196 + index * 41) % 360;
  return 'background:linear-gradient(150deg,hsl(' + hue + ' 30% 34%),hsl(' + hue + ' 34% 19%))';
}

// One row per channel on the roster: the newest video it posted, or nothing when the store has
// none for it. The store only keeps videos of channels on the roster, so a removed feed leaves no
// row and no count behind.
function newestPerChannel() {
  const onRoster = new Set(state.data.channels.map(c => c.id));
  const newest = new Map();
  for (const video of state.data.videos) {
    if (!onRoster.has(video.ch)) continue;
    const current = newest.get(video.ch);
    if (!current || Date.parse(video.published) > Date.parse(current.published)) newest.set(video.ch, video);
  }
  return Array.from(newest.values()).sort((a, b) => Date.parse(b.published) - Date.parse(a.published));
}

// What New shows and counts, and the order auto-roll walks: one definition, so they cannot drift.
// The card you are watching never leaves the list under you: not when a mark makes it watched,
// and not when a search or a channel filter would exclude it. It drops out when you close it.
function unreadVideos() {
  return newestPerChannel().filter(v =>
    v.id === state.open || !(state.data.settings.hideWatched && v.watched));
}

// The store keeps what the last check learned about a channel that has since left the roster.
// New counts only the channels it can still check, so it never names more failures than it has.
function failures() {
  const onRoster = new Set(state.data.channels.map(c => c.id));
  return (state.data.meta.feedErrors || []).filter(e => e && onRoster.has(e.ch));
}

// ---------- rows ----------
// One video, one panel: a picture across the width, the title under it, and one bar at the foot
// with the channel and the age on the left and the marks on the right. Tapping a panel puts the
// player in its place, so the page never jumps under a thumb.
// The panel is 16:9, so the picture asked for is 16:9 too: the 4:3 still YouTube offers first
// has the sides of a wider picture cut off, and titles baked into the artwork lose their edges.
// The 320×180 still is the one every video has; the larger 16:9 stills are missing on older ones.
const posterURL = id => 'https://i.ytimg.com/vi/' + encodeURIComponent(id) + '/mqdefault.jpg';

const BOOKMARK = '<path d="M7 4.5h10a1 1 0 0 1 1 1v15L12 16.5l-6 4v-15a1 1 0 0 1 1-1z"/>';

function cardHTML(video) {
  const channel = chanOf(video.ch);
  const name = channel ? channel.name : video.ch;
  const saved = video.saved === true;
  // A save is a mark on this video, so it keeps a mark of its own on the foot of the panel.
  // Removing from the roster is not one of the marks: it takes a whole channel off the roster
  // for good, so it lives in the More menu, out of a thumb's reach of the bookmark beside it.
  return '<article class="row' + (video.watched ? ' is-seen' : '') + '" data-card="' + esc(video.id) + '">' +
    '<button class="row-hit" data-open="' + esc(video.id) + '">' +
      '<span class="thumb" style="' + thumbStyle(video.ch) + '">' +
        '<span class="initial" aria-hidden="true">' + esc(name.charAt(0)) + '</span>' +
        // Off, the panel keeps the channel's colour and initial, and no picture is requested.
        (state.data.settings.posters
          ? '<img src="' + posterURL(video.id) + '" alt="" loading="lazy" decoding="async" />'
          : '') +
      '</span>' +
      '<span class="row-title">' + esc(video.title) + '</span>' +
      // A brief peek at what the video is about, under its title: the opening of the channel's
      // own description, and nothing when the feed carried none.
      (video.desc ? '<span class="row-desc">' + esc(video.desc) + '</span>' : '') +
    '</button>' +
    '<div class="row-foot">' +
      // The channel and the age open the video as well: the whole panel is the tap target, so a
      // thumb that lands on the line under the title is not a dead spot.
      '<span class="row-meta" data-open="' + esc(video.id) + '">' + esc(name) + ' \u00b7 ' +
        ago(video.published) + (video.watched ? ' \u00b7 watched' : '') + '</span>' +
      '<span class="row-acts">' +
        '<button class="row-save" data-save="' + esc(video.id) + '" aria-pressed="' + saved + '" ' +
          'aria-label="' + (saved ? 'Remove from saved' : 'Save this video') + '">' +
          '<svg viewBox="0 0 24 24" fill="' + (saved ? 'currentColor' : 'none') + '" stroke="currentColor" ' +
            'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + BOOKMARK + '</svg>' +
        '</button>' +
        '<button class="row-more" data-more="' + esc(video.id) + '" aria-haspopup="menu" ' +
          'aria-expanded="' + Boolean(state.menu && state.menu.id === video.id) + '" ' +
          'aria-label="More for ' + esc(video.title) + '">' +
          '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">' +
            '<circle cx="12" cy="5" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="12" cy="19" r="1.7"/>' +
          '</svg>' +
        '</button>' +
      '</span>' +
    '</div>' +
  '</article>';
}

// The menu hangs from its own button: two rows the panel cannot carry as marks. The top and
// right edge are read now, because the page under it can move before the menu closes.
function openMenu(id, button) {
  const rect = button.getBoundingClientRect();
  const below = Math.round(rect.bottom + 6);
  // Two rows at most, so the menu is about this tall: it opens under its button when it fits
  // there, and above it when the foot of the screen is in the way.
  const height = 110;
  const top = below + height <= window.innerHeight
    ? below
    : Math.max(12, Math.round(rect.top - height - 6));
  state.menu = {
    id,
    top,
    right: Math.max(12, Math.round(window.innerWidth - rect.right)),
    dock: Boolean(button.closest('.dock'))
  };
  markBack();
  paintMenu();
}

// The More menu sits over the page rather than inside it: opening or closing it must not redraw
// the screen, or the player would be rebuilt and stop under the reader.
let menuHost = null;
function paintMenu() {
  if (!menuHost) {
    menuHost = document.createElement('div');
    document.body.appendChild(menuHost);
  }
  menuHost.innerHTML = menuHTML();
  document.querySelectorAll('[data-more]').forEach(button => {
    button.setAttribute('aria-expanded', String(Boolean(state.menu && state.menu.id === button.dataset.more)));
  });
}

function closeMenu() {
  state.menu = null;
  paintMenu();
  if (!layerOpen()) unmarkBack();
}

function menuHTML() {
  const menu = state.menu;
  if (!menu) return '';
  const video = state.data.videos.find(v => v.id === menu.id);
  if (!video) return '';
  const channel = chanOf(video.ch);
  // The video's own page on YouTube first. The press that cannot be taken back comes last, and
  // it is the only row that takes a channel off the roster; a channel already off has no row.
  return '<div class="menu-scrim" data-menu-close="1"></div>' +
    '<div class="menu" role="menu" aria-label="More for ' + esc(video.title) + '" ' +
      'style="top:' + menu.top + 'px;right:' + menu.right + 'px">' +
      '<button class="menurow" role="menuitem" data-menu-open="' + esc(video.id) + '">Open on YouTube</button>' +
      (channel
        ? '<button class="menurow danger" role="menuitem" data-unsub="' + esc(video.ch) + '">' +
          'Remove ' + esc(channel.name) + ' from your roster</button>'
        : '') +
    '</div>';
}

// Auto-roll, a fresh open and the dock all bring the player into view. Its top goes just under
// the header, so the whole window is left for a player that grows as its segments arrive.
function scrollToPlayer() {
  const player = $('#player');
  if (!player || player.hidden) return;
  const head = $('.masthead').getBoundingClientRect().height;
  const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const top = window.scrollY + player.getBoundingClientRect().top - head - 16;
  window.scrollTo({ top: Math.max(0, top), behavior: still ? 'auto' : 'smooth' });
}

// Closing what a button opened puts focus back on that button, so a keyboard or a screen reader
// carries on from where it was instead of at the top of the page.
function focusBack(selector) {
  const el = selector ? document.querySelector(selector) : null;
  if (el) el.focus();
}

// A prompt opens at the end of Settings, where the bottom bar covers it and its buttons sit out
// of reach with nothing moving the view. Once it is drawn, bring it above the bar and put focus
// on it, so the keyboard and a screen reader land there too. The bar is measured now, as it is
// taller while a video is playing.
function bringPrompt() {
  const prompt = $('.confirm');
  if (!prompt) return;
  const head = $('.masthead').getBoundingClientRect().height;
  const foot = $('.foot').getBoundingClientRect().height;
  const box = prompt.getBoundingClientRect();
  if (box.top < head || box.bottom > window.innerHeight - foot) {
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    // The top goes under the header, so a prompt taller than the room still shows its question
    // first and its buttons a short scroll below.
    const top = window.scrollY + box.top - head - 16;
    window.scrollTo({ top: Math.max(0, top), behavior: still ? 'auto' : 'smooth' });
  }
  prompt.setAttribute('tabindex', '-1');
  prompt.focus({ preventScroll: true });
}

// One way to change screens, whether it is a tab, an arrow key, or a link in an empty state: the
// player closes, the search from the screen you left is dropped, and the new screen starts at the
// top. A second tap on the screen you are on keeps it, and the video, as it is.
function switchTab(name) {
  // The button in the top bar reads Done while you are in Settings, so pressing it there is the
  // way back to the screen you came from, as Escape is. A second tap on a tab still keeps it.
  if (name === 'settings' && state.tab === 'settings') name = state.prevTab;
  if (name === state.tab) { setSheet(false); return; }
  // Settings is a screen you visit, not one you live in: Escape puts you back where you were.
  if (name === 'settings') { state.prevTab = state.tab; markBack(); }
  state.tab = name;
  state.open = null;
  state.menu = null;
  state.q = '';
  state.rosterQ = '';
  // A question asked in Settings is for that visit: leaving without answering drops it.
  state.pendingRestore = null;
  state.pendingReset = false;
  state.pendingSnapshot = false;
  setSheet(false);
  window.scrollTo(0, 0);
}

// ---------- going back ----------
// A phone's Back gesture is navigation too, so it closes what is open rather than leaving the app:
// the More menu first, then the channel list, then the video, then Settings. One marker entry
// stands in front of the app while any of those is open, and is put back after a step if another
// one is still open.
let dropping = false;

const layerOpen = () => Boolean(state.menu || state.sheet || state.open || state.tab === 'settings');
// A marker being taken back is no longer ours to rely on.
const marked = () => !dropping && Boolean(history.state && history.state.back);

// A close from a button, a tap or Escape takes the marker with it, so no Back press is left
// waiting for something already shut. Only one is ever taken back at a time.
function markBack() { if (!marked()) history.pushState({ back: true }, ''); }
function unmarkBack() {
  if (!marked()) return;
  dropping = true;
  history.back();
}

window.addEventListener('popstate', () => {
  if (dropping) {
    // That step was ours, not the reader's. If something opened while it was in flight, guard it.
    dropping = false;
    if (layerOpen()) markBack();
    return;
  }
  if (!layerOpen()) return;
  if (state.menu) { closeMenu(); }
  else if (state.sheet) setSheet(false);
  else if (state.open) { state.open = null; render(); }
  else switchTab(state.prevTab);
  // Something is still open underneath: mark again, so the next Back closes that and not the app.
  if (layerOpen()) markBack();
});

// ---------- New ----------
function screenNew() {
  const channels = state.data.channels;
  if (!channels.length) {
    // A stranger's first step: add one channel by its address, with the one instruction a phone
    // needs to get that address. A Takeout file arrives a day late and an OPML export may not
    // exist, so both wait as a second way rather than being the first step.
    return '<div class="lede"><h1>New</h1></div>' +
      '<div class="empty"><h3>No channels yet</h3>' +
      '<p>Add a channel to start. In the YouTube app, open the channel, tap Share, then Copy link ' +
      '\u2014 a channel address or its @handle can be pasted here.</p>' +
      '<div class="tools"><input class="search" id="channel-add" type="text" ' +
        'placeholder="Paste a channel link or @handle" aria-label="Add a channel by its address" /></div>' +
      '<div class="actions"><button class="btn primary" data-add-channel="1">Add the channel</button></div>' +
      '<p>Or bring your whole list at once: Settings \u2192 Roster imports subscriptions.csv from ' +
      'Google Takeout, or an OPML file from another reader.</p>' +
      '<button class="btn" data-goto="settings">Open settings</button></div>';
  }

  const unread = unreadVideos();
  // One row per channel with something waiting, so the count is in channels on both sides: how
  // many channels have posted something you have not seen, of the whole roster. The bar above
  // counts the same rows, so the two never disagree and never say more than the roster holds.
  const head = '<div class="lede"><h1>New</h1>' +
    '<span class="tally">' + unread.length + ' of ' + channels.length + ' channels waiting</span>' +
    refreshWheel() + '</div>';

  if (state.checking) {
    // A second try at a few failed channels asks fewer than the whole roster, so the bar follows
    // the check that is actually running.
    const total = state.progress.total || channels.length;
    const done = Math.min(state.progress.done || 0, total);
    const percent = total ? Math.round((done / total) * 100) : 0;
    return head + '<div class="empty"><h3>Checking</h3>' +
      '<p>Asking ' + total + ' channel' + (total === 1 ? '' : 's') + ' for anything new. ' +
      'One request each, right now.</p>' +
      '<div class="loadbar" id="progress" role="progressbar" aria-valuemin="0" ' +
        'aria-valuemax="' + total + '" aria-valuenow="' + done + '" aria-label="Feeds answered">' +
        '<span class="loadbar-fill" style="width:' + percent + '%"></span>' +
      '</div>' +
      '<p class="loadbar-note" id="progress-label">' + progressLine(done, total) + '</p></div>';
  }

  const failed = failures();
  const shelf = continueShelf();

  if (!unread.length) {
    // "Nothing new" claims the check succeeded, and it may not have: a screen where every channel
    // was refused says what did happen instead of promising a catch-up it did not see.
    const answered = channels.length - failed.length;
    const headline = failed.length ? 'Nothing new arrived' : 'Nothing new';
    const body = failed.length
      ? (answered
          ? answered + ' of ' + channels.length + ' channel' + (channels.length === 1 ? '' : 's') +
            ' answered and posted nothing you have not seen.'
          : 'No channel answered, so nothing new could be seen.')
      : 'You are caught up. ' + channels.length + ' channel' + (channels.length === 1 ? ' was' : 's were') + ' checked ' +
        (state.data.meta.lastChecked ? ago(state.data.meta.lastChecked) : 'on this visit') +
        ' and none of them posted anything you have not seen.';
    return head + shelf + '<div class="empty"><h3>' + headline + '</h3><p>' + body + '</p></div>';
  }

  // Marking everything watched clears the screen, so the control waits at the end of the list
  // rather than beside the heading, where a stray thumb could reach it before reading anything.
  return head + shelf +
    '<div class="list">' + unread.map(cardHTML).join('') + '</div>' +
    '<div class="list-end"><button class="btn" data-markall="1">Mark all watched</button></div>';
}

// ---------- All ----------
// One matcher for both screens that carry a search box, so a title found in All is found
// in Saved by the same rule.
function matchesText(video, needle) {
  const channel = chanOf(video.ch);
  return (video.title + ' ' + (channel ? channel.name : '')).toLowerCase().includes(needle);
}

const searchNeedle = () => state.q.trim().toLowerCase();

function visibleVideos() {
  const settings = state.data.settings;
  const needle = searchNeedle();
  const list = state.data.videos.filter(video => {
    if (video.id === state.open) return true;
    if (!chanOf(video.ch)) return false;
    if (settings.hideWatched && video.watched) return false;
    if (state.ch && video.ch !== state.ch) return false;
    return !needle || matchesText(video, needle);
  });
  return state.oldestFirst ? list.slice().reverse() : list;
}

// Videos you started and did not finish. The playhead is already kept, so finding one again should
// not mean scrolling All until it turns up.
function continueVideos(limit = 4) {
  return state.data.videos
    .filter(video => (video.resume || 0) > 0 && !video.watched && chanOf(video.ch) && video.id !== state.open)
    .sort((a, b) => Date.parse(b.published) - Date.parse(a.published))
    .slice(0, limit);
}

function continueShelf() {
  const list = continueVideos();
  if (!list.length) return '';
  return '<div class="shelf"><div class="shelf-head"><h2>Continue watching</h2>' +
    '<span class="tally">' + list.length + ' started</span></div>' +
    '<div class="shelf-list">' + list.map(cardHTML).join('') + '</div></div>';
}

// The cards on this screen, in order: what "next" is measured against.
function queueIds() {
  return (state.tab === 'all' ? visibleVideos()
    : state.tab === 'saved' ? savedVideos()
    : unreadVideos()).map(v => v.id);
}

function screenAll() {
  const channels = state.data.channels;
  const visible = visibleVideos();

  const active = state.ch ? chanOf(state.ch) : null;
  // One trigger instead of 166 chips: the list opens as a searchable sheet, and the button
  // itself carries the filter, so the reading column is never pushed down by the roster.
  const sheet = channelSheet();

  const head = '<div class="lede"><h1>All</h1>' +
    '<span class="tally">' + visible.length + ' shown of ' + state.data.videos.length + '</span>' +
    (channels.length ? refreshWheel() : '') + '</div>' +
    '<div class="tools"><input class="search" id="search" type="search" placeholder="Search titles and channels" ' +
    'value="' + esc(state.q) + '" aria-label="Search titles and channels" /></div>' +
    '<div class="filters">' +
      // The one switch for watched videos: it saves the same setting as Settings → Hide watched,
      // so the chip and the switch always show the same state, and the screen keeps none of its own.
      '<button class="chip" data-set="hideWatched" aria-pressed="' + state.data.settings.hideWatched + '">Unwatched only</button>' +
      '<button class="chip" data-flag="oldestFirst" aria-pressed="' + state.oldestFirst + '">Oldest first</button>' +
    '</div>' +
    '<div class="chanbar">' +
      '<button class="chanpick' + (active ? ' is-on' : '') + '" data-sheet="1" aria-haspopup="dialog" ' +
      'aria-expanded="' + (state.sheet ? 'true' : 'false') + '">' +
        '<span>' + esc(active ? active.name : 'All channels') + '</span>' +
        '<svg class="chanpick-i" viewBox="0 0 12 8" width="12" height="8" aria-hidden="true">' +
          '<path d="M1 1.5 6 6.5l5-5" fill="none" stroke="currentColor" stroke-width="1.6" ' +
          'stroke-linecap="round" stroke-linejoin="round"/></svg>' +
      '</button>' +
      (active
        ? '<button class="tlink" data-ch="">Show all channels</button>'
        : '<span class="tally">' + channels.length + ' channels</span>') +
    '</div>';

  if (!visible.length) {
    if (!state.data.videos.length) {
      return head + '<div class="empty"><h3>Nothing stored yet</h3>' +
        '<p>No videos have been stored. Add channels in settings, then let YoutubeCurator check them once.</p></div>' + sheet;
    }
    return head + '<div class="empty"><h3>Nothing matches</h3>' +
      '<p>No stored video matches this filter. Clear the search or pick another channel.</p>' +
      '<button class="tlink" data-clear="1">Clear filters</button></div>' + sheet;
  }

  // A library of a few thousand videos is not drawn in one go: the first screenful arrives at once,
  // and the rest on request. A card auto-roll is about to play is drawn too, so the player has its
  // slot even when the roll has moved past the first screenful.
  const openAt = state.open ? visible.findIndex(video => video.id === state.open) + 1 : 0;
  const shown = visible.slice(0, Math.max(state.showCount, openAt));
  const more = visible.length > shown.length
    ? '<div class="list-end"><button class="tlink" data-more="1">Show ' +
      Math.min(120, visible.length - shown.length) + ' more of ' + visible.length +
      '</button></div>'
    : '';
  return head + '<div class="list">' + dayList(shown) + '</div>' + more + sheet;
}

// ---------- Saved ----------
// A save is a mark on the card, not a second library: the video stays where it was and only
// gains a flag, so a save survives every check and a watched mark changes nothing about it.
function savedVideos() {
  const needle = searchNeedle();
  return state.data.videos.filter(video =>
    video.saved === true && chanOf(video.ch) && (!needle || matchesText(video, needle)));
}

function screenSaved() {
  const kept = state.data.videos.filter(video => video.saved === true && chanOf(video.ch));
  const saved = savedVideos();
  const head = '<div class="lede"><h1>Saved</h1>' +
    '<span class="tally">' + saved.length + ' kept</span></div>';

  if (!kept.length) {
    return head + '<div class="empty"><h3>Nothing saved yet</h3>' +
      '<p>Tap Save on a card, or in the player, and the video lands here. Marking it watched ' +
      'does not take it away.</p></div>';
  }

  // The same box as All: a kept video should be as easy to find as any other.
  const tools = '<div class="tools"><input class="search" id="search" type="search" ' +
    'placeholder="Search saved videos" value="' + esc(state.q) + '" ' +
    'aria-label="Search saved videos" /></div>';

  if (!saved.length) {
          return head + tools + '<div class="empty"><h3>Nothing matches</h3>' +
      '<p>No video you saved matches this search.</p>' +
      '<button class="tlink" data-clear="search">Clear the search</button></div>';
  }

  return head + '<p class="lede-sub">Kept on this machine, newest first. Nothing here is ' +
    'removed because you watched it.</p>' + tools +
    '<div class="list">' + dayList(saved) + '</div>';
}

// How many stored videos each channel has, so the sheet can say what a pick will show.
function channelCounts() {
  const hide = state.data.settings.hideWatched;
  const counts = new Map();
  let total = 0;
  for (const video of state.data.videos) {
    if (!chanOf(video.ch)) continue;
    if (hide && video.watched) continue;
    counts.set(video.ch, (counts.get(video.ch) || 0) + 1);
    total += 1;
  }
  return { counts, total };
}

function channelSheet() {
  if (!state.sheet) return '';
  const channels = state.data.channels;
  const { counts, total } = channelCounts();
  const q = state.sheetQ.trim();
  const needle = q.toLowerCase();
  const matching = channels.filter(c => !needle ||
    c.name.toLowerCase().includes(needle) ||
    String(c.handle || '').toLowerCase().includes(needle));
  const rows = matching.map(c =>
    '<button class="sheetrow' + (state.ch === c.id ? ' is-on' : '') + '" data-ch="' + esc(c.id) + '">' +
      '<span class="sheetrow-n">' + esc(c.name) + '</span>' +
      '<span class="sheetrow-c">' + (counts.get(c.id) || 0) + '</span>' +
    '</button>').join('');

  // No grab bar and no aria-modal: the sheet does not drag and has no focus trap, so it claims neither.
  return '<div class="sheet-scrim" data-sheet-close="1"></div>' +
    '<div class="sheet" role="dialog" aria-label="Channels">' +
      '<div class="sheet-head"><h2>Channels</h2>' +
        '<button class="sheetclose" data-sheet-close="1" aria-label="Close the channel list">\u00d7</button>' +
      '</div>' +
      '<input class="search sheet-search" id="sheet-search" type="search" placeholder="Find a channel" ' +
      'value="' + esc(state.sheetQ) + '" aria-label="Find a channel" />' +
      '<div class="sheetlist">' +
        '<button class="sheetrow' + (state.ch === null ? ' is-on' : '') + '" data-ch="">' +
          '<span class="sheetrow-n">All channels</span><span class="sheetrow-c">' + total + '</span></button>' +
        rows +
        (matching.length ? '' : '<p class="sheet-empty">No channel matches \u201c' + esc(q) + '\u201d.</p>') +
      '</div>' +
    '</div>';
}

// Opening and closing always drops the sheet search, so it never reopens on an old filter.
function setSheet(open) {
  state.sheet = open;
  state.sheetQ = '';
  render();
  // The box is the reason the sheet exists, so it is ready to type in.
  if (open) { markBack(); const box = $('#sheet-search'); if (box) box.focus(); }
}

// ---------- Settings ----------
function failuresList() {
  const failed = failures();
  if (!failed.length) return '';
  const total = state.data.channels.length;
  // The count is the summary the New screen used to carry: a failure is explained here, beside
  // the list of channels it belongs to.
  return '<p class="datanote">' + failed.length + ' channel' + (failed.length === 1 ? '' : 's') +
    ' could not be checked just now' + (failed.length === total ? '' : ' out of ' + total) + '.</p>' +
    '<ul class="failures">' + failed.map(f => {
      const channel = chanOf(f.ch);
      return '<li>' + esc(channel ? channel.name : f.ch) + ' <span class="why">\u2014 ' + esc(f.message) + '</span></li>';
    }).join('') + '</ul>' +
    '<div class="actions"><button class="btn" data-retry-failed="1">Check these again</button></div>';
}

// A channel whose feed was full and whose oldest entry was newer than anything stored posted more
// than the feed can carry. Saying so is the honest thing: the missing videos cannot be fetched.
function missedList() {
  const missed = state.data.meta.missed || [];
  if (!missed.length) return '';
  return '<p class="datanote">' + missed.length + ' channel' + (missed.length === 1 ? '' : 's') +
    ' posted more than one check can see, so something older is not here. Each answered with a full ' +
    'feed whose oldest video was newer than anything already here, and YoutubeCurator cannot reach ' +
    'the rest:</p>' +
    '<ul class="failures">' + missed.map(m => {
      const channel = chanOf(m.ch);
      const seen = channel ? channel.name : m.ch;
      return '<li>' + esc(seen) + ' <span class="why">\u2014 since ' +
        esc(new Date(m.at).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })) +
        '</span></li>';
    }).join('') + '</ul>';
}

// One row per channel, with the two things worth doing to one: put it to sleep for a week, or take
// it off the roster, which takes its videos with it.
function channelRows(list = state.data.channels) {
  const now = Date.now();
  return list.map(channel => {
    const asleep = Boolean(channel.snoozedUntil && Date.parse(channel.snoozedUntil) > now);
    const when = asleep
      ? new Date(channel.snoozedUntil).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })
      : '';
    return '<div class="chanrow"><span class="nmcol"><span class="nm">' + esc(channel.name) + '</span>' +
      '<span class="hd">' + esc(channel.handle || channel.id) + '</span>' +
      (asleep ? '<span class="hd">\u00b7 asleep until ' + esc(when) + '</span>' : '') + '</span>' +
      '<span class="chanacts">' +
        '<button class="rm" data-snooze="' + esc(channel.id) + '" data-days="' + (asleep ? 0 : 7) + '">' +
          (asleep ? 'Wake' : 'Snooze') + '</button>' +
        '<button class="rm" data-remove="' + esc(channel.id) + '" ' +
          'aria-label="Remove ' + esc(channel.name) + ' from your roster">Remove</button>' +
      '</span></div>';
  }).join('');
}

function screenSettings() {
  const s = state.data.settings;
  const channels = state.data.channels;
  // The filter over the roster: one visit only, like the search boxes on the other screens, and it
  // reads the name, the handle and the channel id, so any of the three finds the channel.
  const rosterNeedle = state.rosterQ.trim().toLowerCase();
  const listed = rosterNeedle
    ? channels.filter(c => (c.name + ' ' + (c.handle || '') + ' ' + c.id).toLowerCase().includes(rosterNeedle))
    : channels;
  const rows = channelRows(listed);

  // Settings is long: the jump row puts every section one press away, so a roster of a hundred
  // channels or a long list of failed feeds never has to be scrolled past.
  const jumps = [['set-watching', 'Watching'], ['set-checking', 'Checking'],
    ['set-player', 'Playback'], ['set-data', 'Your data'], ['set-roster', 'Roster'],
    ['set-danger', 'Danger']];

  return '<div class="lede"><h1>Settings</h1></div>' +
    '<p class="lede-sub">The choices behind the app. Everything here is one switch or one file. ' +
      'It is dark by design.</p>' +
    '<nav class="filters" aria-label="Settings sections">' +
      jumps.map(([id, label]) => '<button class="chip" data-jump="' + id + '">' + label + '</button>').join('') +
    '</nav>' +

    '<section class="section" id="set-watching"><h2>Watching</h2>' +
      '<div class="setrow"><div><div class="label">Hide watched</div>' +
        '<div class="sub">A video you mark watched leaves the list and does not come back. ' +
        'This is the same switch as Unwatched only on All.</div></div>' +
        '<button class="switch" role="switch" aria-checked="' + s.hideWatched + '" data-set="hideWatched" aria-label="Hide watched"></button></div>' +
    '</section>' +

    '<section class="section" id="set-checking"><h2>Checking for new videos</h2>' +
      '<div class="setrow"><div><div class="label">Refresh when I open the app</div>' +
        '<div class="sub">One request per channel when you open it. The wheel on New and All checks while the app is open; nothing runs in the background.</div></div>' +
        '<button class="switch" role="switch" aria-checked="' + s.refreshOnOpen + '" data-set="refreshOnOpen" aria-label="Refresh when I open the app"></button></div>' +
      '<div class="setrow"><div><div class="label">Channels</div>' +
        '<div class="sub">' + channels.length + ' in your roster. Add, remove or import them under Roster.</div></div></div>' +
      '<p class="datanote">' + (state.data.meta.lastChecked
        ? 'Last checked ' + ago(state.data.meta.lastChecked) + '.'
        : 'Nothing has been checked yet.') + '</p>' +
      failuresList() +
      missedList() +
    '</section>' +

    '<section class="section" id="set-player"><h2>Playback</h2>' +
      '<p class="hint">Where the picture comes from. The ad-free sources never ask YouTube for an ad-bearing player, so there is nothing to block.</p>' +
      '<div class="chips">' +
        [['youtube', 'YouTube'], ['piped', 'Public server'], ['local', 'Local stream']]
          .map(([value, label]) => '<button class="chip" data-source="' + value + '" aria-pressed="' + (s.player === value) + '">' + label + '</button>')
          .join('') +
      '</div>' +
      '<p class="datanote">' + playerNote(s.player) + '</p>' +
      (s.player === 'piped'
        ? '<div class="tools"><input class="search" id="piped-api" value="' + esc(s.pipedApi) + '" aria-label="Public server address" /></div>' +
          '<p class="datanote">One server failing is expected, so the rest are tried in turn: <b>' +
          esc([s.pipedApi].concat(PIPED_FALLBACK.filter(host => host !== s.pipedApi)).join(' \u2192 ')) + '</b>. The last one that worked ' +
          'is tried next, and a server that fails outright is left alone until you reload.</p>'
        : '') +
      (s.player === 'local' && !state.meta.ytdlp
        ? '<p class="datanote error">The helper program yt-dlp was not found on this machine, so the local ' +
          'stream cannot be played. Install it, or use one of the other two sources.</p>'
        : '') +
      (s.player === 'local'
        ? '<div class="chips" style="margin-top:6px">' +
            [[0, 'Best'], [480, '480p'], [720, '720p'], [1080, '1080p'], [1440, '1440p']]
              .map(([value, label]) => '<button class="chip" data-quality="' + value + '" aria-pressed="' +
                (s.localQuality === value) + '">' + label + '</button>').join('') +
          '</div>' +
          '<p class="datanote">The most the local source will fetch. A phone rarely needs more than ' +
            '1080p, and a smaller file starts sooner.</p>'
        : '') +
      '<div class="setrow" style="margin-top:6px"><div><div class="label">Skip sponsor segments</div>' +
        '<div class="sub">SponsorBlock, a public list of sponsor times, looked up by video id. Skips the ' +
        'in-video sponsor read \u2014 not YouTube\u2019s ads.</div></div>' +
        '<button class="switch" role="switch" aria-checked="' + s.sponsorBlock + '" data-set="sponsorBlock" aria-label="Skip sponsor segments"></button></div>' +
      '<div class="setrow" style="margin-top:6px"><div><div class="label">Play the next one automatically</div>' +
        '<div class="sub">When a video ends, the next card on this screen opens and starts \u2014 straight down the list, no countdown.</div></div>' +
        '<button class="switch" role="switch" aria-checked="' + s.autoRoll + '" data-set="autoRoll" aria-label="Play the next video automatically"></button></div>' +
      '<div class="setrow" style="margin-top:6px"><div><div class="label">Load video pictures</div>' +
        '<div class="sub">Card covers come from i.ytimg.com, Google\u2019s image host, one request per card. ' +
        'Off, each card keeps its channel\u2019s colour and initial, and no picture is requested.</div></div>' +
        '<button class="switch" role="switch" aria-checked="' + s.posters + '" data-set="posters" aria-label="Load video pictures"></button></div>' +
      '<p class="datanote">Pictures come from YouTube, so it sees that this computer asked for each card. ' +
        'Switch them off above and no picture is fetched.</p>' +
    '</section>' +

    '<section class="section" id="set-data"><h2>Your data</h2>' +
      '<p class="hint">The roster, the videos and these settings are one file on this machine: ' +
        '<code>data/youtubecurator.json</code>. Keep a copy and you can bring it back, or move it to another computer.</p>' +
      '<p class="datanote">Before the first change of each day, YoutubeCurator also keeps a copy of the library ' +
        'as it found it — seven days deep, in a folder beside the library.</p>' +
      '<div class="actions">' +
        '<button class="btn primary" data-export="1">Export a copy</button>' +
        '<button class="btn" data-restore="1">Restore from a backup</button>' +
        '<input class="file" id="restore-file" type="file" accept="application/json,.json" />' +
      '</div>' +
      (state.error ? '<p class="datanote error" role="alert">' + esc(state.error) + '</p>' : '') +
      (state.notice ? '<p class="datanote" role="status">' + esc(state.notice) + '</p>' : '') +
      restorePrompt() +
      snapshotRow() +
      snapshotPrompt() +
    '</section>' +

    '<section class="section" id="set-roster"><h2>Roster</h2>' +
      '<p class="hint">Order is alphabetical. Import replaces the roster; videos from channels no longer ' +
        'listed go with it. Removing a channel also takes its videos, saved or not, and it stays ' +
        'subscribed on YouTube. Snoozing keeps it out of checks for a week.</p>' +
      '<div class="actions"><button class="btn" data-import="1">Import</button>' +
        '<input class="file" id="roster-file" type="file" accept=".csv,.opml,text/csv,text/plain,text/xml" /></div>' +
      '<div class="tools"><input class="search" id="channel-add" type="text" ' +
        'placeholder="Paste a channel link or @handle" aria-label="Add a channel by its address" /></div>' +
      '<div class="actions"><button class="btn" data-add-channel="1">Add the channel</button></div>' +
      (channels.length
        ? '<div class="tools"><input class="search" id="roster-search" type="search" ' +
          'placeholder="Filter channels" value="' + esc(state.rosterQ) + '" aria-label="Filter channels" /></div>' +
          (listed.length ? rows : '<p class="hint">No channel matches that filter.</p>')
        : '<p class="hint">No channels yet. Import subscriptions.csv, or add one above.</p>') +
    '</section>' +

    '<section class="section danger" id="set-danger"><h2>Danger</h2>' +
      '<p class="hint">Erasing is immediate. Settings \u2192 Your data can bring back the copy from the ' +
        'start of the day \u2014 anything marked since this morning is lost.</p>' +
      '<div class="actions"><button class="btn danger" data-reset="1">Reset to factory settings</button></div>' +
      resetPrompt() +
    '</section>';
}

function playerNote(source) {
  if (source === 'youtube') return 'YouTube\u2019s own embed. Ads play, and the private mode sends no cookies. SponsorBlock reads the playhead from the player\u2019s own API and seeks past the read.';
  if (source === 'piped') return 'A public server resolves the stream and serves it: no ads, no YouTube player. Public servers come and go, so one failing is expected \u2014 the next on the list is tried automatically.';
  return 'The stream is resolved on this machine by a helper program, yt-dlp, and played directly, so there is no ad-bearing player at all.';
}

function restorePrompt() {
  const pending = state.pendingRestore;
  if (!pending) return '';
  const when = pending.exportedAt ? new Date(pending.exportedAt).toLocaleString() : 'a backup with no date';
  return '<div class="confirm"><p><b>Replace this library?</b> The roster, the videos and the settings here ' +
    'are replaced by ' + esc(when) + ' \u2014 ' + pending.channels + ' channel' + (pending.channels === 1 ? '' : 's') +
    ' and ' + pending.videos + ' video' + (pending.videos === 1 ? '' : 's') + '. It replaces rather than merges, and this cannot be undone.</p>' +
    '<div class="actions" style="margin-top:0">' +
      '<button class="btn primary" data-apply-restore="1">Replace with the backup</button>' +
      '<button class="btn" data-cancel-restore="1">Keep this library</button>' +
    '</div></div>';
}

// A copy with no videos says so, rather than reading "0 videos".
function videoCount(n) {
  return n ? n + ' video' + (n === 1 ? '' : 's') : 'no videos';
}

function snapshotRow() {
  const snap = state.meta.snapshot;
  if (!snap) return '<p class="datanote">No daily copy yet \u2014 one is kept at the start of each day.</p>';
  return '<p class="datanote">The newest copy is from ' + snapshotWhen(snap.name) + ' \u2014 ' +
    snap.channels + ' channel' + (snap.channels === 1 ? '' : 's') + ' and ' +
    videoCount(snap.videos) + '.</p>' +
    '<div class="actions"><button class="btn" data-snapshot-restore="1">Bring back that copy</button></div>';
}

function snapshotPrompt() {
  const snap = state.meta.snapshot;
  if (!state.pendingSnapshot || !snap) return '';
  return '<div class="confirm"><p><b>Put back the copy from ' + snapshotWhen(snap.name) +
    ' (' + snapshotDay(snap.name) + ')?</b> ' +
    'The roster, the videos and the settings here are replaced by ' + snap.channels + ' channel' +
    (snap.channels === 1 ? '' : 's') + ' and ' + videoCount(snap.videos) +
    '. Anything marked since then is lost. The copy itself stays where it is.</p>' +
    '<div class="actions" style="margin-top:0">' +
      '<button class="btn primary" data-apply-snapshot="1">Put it back</button>' +
      '<button class="btn" data-cancel-snapshot="1">Keep this library</button>' +
    '</div></div>';
}

function resetPrompt() {
  if (!state.pendingReset) return '';
  return '<div class="confirm danger"><p><b>Erase everything?</b> The roster (' + state.data.channels.length +
    ' channel' + (state.data.channels.length === 1 ? '' : 's') + '), the ' + state.data.videos.length + ' videos it has seen, your watched marks and these ' +
    'settings are deleted from the library file on this machine. A copy you already exported is a file on your ' +
    'disk and is not touched. This cannot be undone.</p>' +
    '<div class="actions" style="margin-top:0">' +
      '<button class="btn danger" data-apply-reset="1">Erase everything</button>' +
      '<button class="btn" data-cancel-reset="1">Keep my data</button>' +
    '</div></div>';
}

// ---------- paint ----------
function updateChrome() {
  const unread = state.data.channels.length ? unreadVideos().length : 0;
  // The bar answers the one question the app is opened with: is there anything waiting?
  $('#dateline').textContent = !state.data.channels.length ? 'No channels yet'
    : unread ? unread + ' new' : 'Nothing new';
  document.querySelectorAll('[role="tab"]').forEach(tab => {
    tab.setAttribute('aria-selected', String(tab.dataset.tab === state.tab));
  });
  // The button that opens Settings reads Done while you are there: pressing it again is the way
  // back, so it is never a pressed-in button that does nothing.
  const label = $('.set-label');
  if (label) label.textContent = state.tab === 'settings' ? 'Done' : 'Settings';
}

// The dock is the promise that the video is still there once the list has scrolled away: one tap
// brings the playing card back, and closing it from here stops the video.
function renderDock() {
  const el = $('#dock');
  if (!el) return;
  const video = state.open ? state.data.videos.find(v => v.id === state.open) : null;
  // No player, no dock: it names the thing that is actually playing on this screen.
  const show = Boolean(video) && Boolean(state.player) &&
    (state.tab === 'new' || state.tab === 'all' || state.tab === 'saved');
  el.hidden = !show;
  if (!show) { el.innerHTML = ''; return; }
  const channel = chanOf(video.ch);
  const saved = video.saved === true;
  el.innerHTML = '<button class="dock-main" data-dock-show="1">' +
      '<span class="dock-dot" aria-hidden="true"></span>' +
      '<span class="dock-text">' +
        '<span class="dock-k">Playing' + (channel ? ' \u00b7 ' + esc(channel.name) : '') + '</span>' +
        '<span class="dock-t">' + esc(video.title) + '</span>' +
      '</span>' +
    '</button>' +
    '<button class="dock-x" data-save="' + esc(video.id) + '" aria-pressed="' + saved + '" ' +
      'aria-label="' + (saved ? 'Remove from saved' : 'Save this video') + '">' +
      (saved ? 'Saved' : 'Save') + '</button>' +
    // The dock keeps the marks reachable once the playing card has scrolled away: Save sits
    // beside the More menu, as the bookmark and three dots sit on a card's foot.
    '<button class="dock-x dock-more" data-more="' + esc(video.id) + '" aria-haspopup="menu" ' +
      'aria-expanded="' + Boolean(state.menu && state.menu.id === video.id) + '" ' +
      'aria-label="More for ' + esc(video.title) + '">' +
      '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">' +
        '<circle cx="12" cy="5" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="12" cy="19" r="1.7"/>' +
      '</svg>' +
    '</button>' +
    '<button class="dock-x" data-close-player="1" aria-label="Close the player">Close</button>';
}

function render() {
  if (!state.data) return;
  $('#view').innerHTML = (state.tab === 'new' ? screenNew()
    : state.tab === 'all' ? screenAll()
    : state.tab === 'saved' ? screenSaved()
    : screenSettings());

  document.body.classList.toggle('is-sheet', Boolean(state.sheet));

  updateChrome();

  const search = $('#search');
  if (search && document.activeElement !== search) search.value = state.q;

  syncPlayer();
  renderDock();
  paintMenu();
  placeToast();

  // Whatever closed the last layer, its marker goes with it.
  if (!layerOpen()) unmarkBack();
}

function progressLine(done, total) {
  return done + ' of ' + total + (total === 1 ? ' channel answered' : ' channels answered');
}

// The bar is moved where it stands rather than by rebuilding the screen: a render per channel
// would take the note away and put it back under the reader every few milliseconds.
function paintProgress() {
  const bar = $('#progress');
  if (!bar) return;
  const total = state.progress.total;
  const done = Math.min(state.progress.done, total);
  const fill = bar.querySelector('.loadbar-fill');
  if (fill) fill.style.width = (total ? Math.round((done / total) * 100) : 0) + '%';
  bar.setAttribute('aria-valuenow', String(done));
  const label = $('#progress-label');
  if (label) label.textContent = progressLine(done, total);
}

// A wheel on New and All counts down to the next check. Tapping it checks now. The ring is
// the countdown, the arrow turns while the feeds are asked, and the label says both.
function refreshLeft() {
  return Math.max(0, Math.ceil((state.refreshAt - Date.now()) / 1000));
}
const clockText = seconds => Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');

function refreshWheel() {
  const busy = state.checking;
  const left = refreshLeft();
  const label = busy ? 'Checking\u2026' : left > 0 ? 'Refresh in ' + clockText(left) : 'Refresh now';
  const share = state.refreshAt
    ? Math.min(1, Math.max(0, (state.refreshAt - Date.now()) / REFRESH_EVERY)) : 0;
  return '<button class="wheel' + (busy ? ' is-busy' : '') + '" type="button" data-refresh="1"' +
    (busy ? ' disabled' : '') + ' aria-label="Check channels for new videos">' +
    '<span class="wheel-dial" aria-hidden="true">' +
      '<svg viewBox="0 0 28 28" width="28" height="28" aria-hidden="true">' +
        '<circle class="wheel-track" cx="14" cy="14" r="11" fill="none" stroke-width="2.5"/>' +
        '<circle class="wheel-arc" cx="14" cy="14" r="11" fill="none" stroke-width="2.5" stroke-linecap="round" ' +
          'stroke-dasharray="' + WHEEL_LEN.toFixed(2) + '" ' +
          'stroke-dashoffset="' + (WHEEL_LEN * (1 - share)).toFixed(2) + '" transform="rotate(-90 14 14)"/>' +
      '</svg>' +
      '<svg class="wheel-arrow" viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">' +
        '<path d="M19 12a7 7 0 1 1-2.05-4.95" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>' +
        '<path d="M19 4.5V8h-3.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>' +
      '</svg>' +
    '</span>' +
    '<span class="wheel-label" id="refresh-label">' + esc(label) + '</span>' +
  '</button>';
}

// Only the label and the ring move each second: the screen is not drawn again for the clock.
function paintRefreshWheel() {
  const label = $('#refresh-label');
  if (!label) return;
  const busy = state.checking;
  const left = refreshLeft();
  const text = busy ? 'Checking\u2026' : left > 0 ? 'Refresh in ' + clockText(left) : 'Refresh now';
  if (label.textContent !== text) label.textContent = text;
  const ring = document.querySelector('.wheel-arc');
  if (ring) {
    const share = state.refreshAt
      ? Math.min(1, Math.max(0, (state.refreshAt - Date.now()) / REFRESH_EVERY)) : 0;
    ring.setAttribute('stroke-dashoffset', (WHEEL_LEN * (1 - share)).toFixed(2));
  }
}

let refreshTimer = null;
function scheduleRefresh() {
  state.refreshAt = Date.now() + REFRESH_EVERY;
  paintRefreshWheel();
  if (refreshTimer) return;
  refreshTimer = setInterval(() => {
    paintRefreshWheel();
    if (document.visibilityState !== 'visible' || state.checking) return;
    if (state.tab !== 'new' && state.tab !== 'all') return;
    if (!state.data || !state.data.channels.length) return;
    if (Date.now() >= state.refreshAt) check();
  }, 1000);
}

// The player is built once and stays for the session. syncPlayer gives it the open video, or
// closes it when there is none; no screen redraw tears it down.
function syncPlayer() {
  if (!state.player) return;
  const video = state.open ? state.data.videos.find(v => v.id === state.open) : null;
  if (!video) { state.player.close(); return; }
  const beginPlay = state.playNext;
  state.playNext = false;
  state.player.open(video, {
    beginPlay,
    startAt: video.resume || 0,
    settings: state.data.settings,
    ytdlp: state.meta.ytdlp
  });
}

// The video that just ended is watched as auto-roll moves past it. The player only reports the
// end; this owns the list and the choice of what comes next.
async function finishedVideo(id) {
  const ids = queueIds();
  const nextId = rollTarget({
    queueIds: ids,
    libraryIds: state.data.videos.map(v => v.id),
    watchedIds: state.data.videos.filter(v => v.watched).map(v => v.id),
    id,
    autoRoll: state.data.settings.autoRoll
  });
  // Nothing unwatched left anywhere: mark it and leave the player on the end frame.
  if (!nextId) { await saveWatched(id, true); return; }
  const next = state.data.videos.find(v => v.id === nextId);
  // Mark first, then open the next video: one render instead of two, and the same player
  // takes the next video with the permission the reader already gave it.
  await markFinished(id);
  if (state.open !== id) return; // closed or moved on while the mark was in flight
  // The roll has left the cards on this screen (New has one per channel), so open the rest
  // in All, where the next row is written: a filter that just ran out would hide it.
  const switched = !ids.includes(nextId);
  if (switched) { state.tab = 'all'; state.q = ''; state.ch = null; }
  state.playNext = true;
  state.open = nextId;
  markBack();
  render();
  scrollToPlayer();
  // The list changed on its own, so say why: a silent jump to another screen reads as a bug.
  if (switched) toast('Auto-roll \u00b7 continuing in All');
  else if (next) toast('Auto-roll \u00b7 ' + next.title);
}

let toastTimer = null;
let toastAction = null;
// The bottom bar is taller while a video plays: measuring it as the note opens keeps the note
// clear of the dock, so a long note is read whole rather than cut off behind the bar.
function placeToast() {
  const note = $('#toast');
  const foot = $('.foot');
  if (!note || !foot) return;
  note.style.bottom = Math.round(foot.getBoundingClientRect().height) + 12 + 'px';
}

// A toast can offer to take back what it just announced. The one thing worth undoing is the mark
// that hides a whole screen, so it waits longer than a plain note and leaves without a word.
function toast(message, action) {
  const el = $('#toast');
  toastAction = action || null;
  el.innerHTML = esc(message) + (action
    ? ' <button class="toast-act" data-toast-act="1">' + esc(action.label) + '</button>'
    : '');
  placeToast();
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.classList.remove('show');
    toastAction = null;
  }, action ? 9000 : 2400);
}

// A phone's installed app has no back button, and following the link to the file swaps the screen
// for a download with no way out. So the copy is fetched in place and handed over as a file: the
// screen stays where it is, and the copy still lands in Downloads.
async function downloadCopy() {
  try {
    const res = await fetch('/api/export');
    if (!res.ok) throw new Error('The copy could not be made. The server answered ' + res.status + '.');
    const named = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') || '');
    const link = document.createElement('a');
    const url = URL.createObjectURL(await res.blob());
    link.href = url;
    link.download = named ? named[1] : 'youtubecurator-backup.json';
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    toast('Copy saved to your downloads');
  } catch (error) { toast(error.message); }
}

async function undoWatched(marks) {
  try {
    const res = await api('/api/watched-restore', { method: 'POST', body: { marks } });
    state.data = res.data;
    render();
    updateChrome();
    toast('Marks put back');
  } catch (error) { toast(error.message); }
}

// A video another tab or a removed feed has taken away is not an error on this screen: read the
// library as it is now, close the player if its video is gone, and show no error toast.
async function resync() {
  try {
    const res = await api('/api/state');
    state.data = res.data;
    if (state.open && !state.data.videos.some(v => v.id === state.open)) {
      state.open = null;
    }
    render();
    updateChrome();
  } catch { /* the library was already asked for; nothing more to say */ }
}

// ---------- actions ----------
// The video that just ended is watched as auto-roll moves past it, so New and its count keep up.
// This one does not render on its own: the caller is about to open the next card anyway.
async function markFinished(id) {
  try {
    const res = await api('/api/watched', { method: 'POST', body: { id, watched: true } });
    state.data = res.data;
  } catch (error) {
    if (error.status === 404) { await resync(); return; }
    toast(error.message);
  }
}

async function saveWatched(id, watched) {
  try {
    const res = await api('/api/watched', { method: 'POST', body: { id, watched } });
    state.data = res.data;
    // In place of a re-render: the player you are in keeps playing and only its button flips.
    if (state.open === id && state.player) state.player.setWatched(watched);
    else render();
    updateChrome();
    toast(watched ? 'Marked watched' : 'Marked unwatched');
  } catch (error) {
    if (error.status === 404) { await resync(); return; }
    toast(error.message);
  }
}

async function markSaved(id, saved) {
  try {
    const res = await api('/api/saved', { method: 'POST', body: { id, saved } });
    state.data = res.data;
    // Like a watched mark: an open player keeps playing, and its Save and the bar's flip in place.
    if (state.open === id && state.player) {
      state.player.setSaved(saved);
      renderDock();
    } else render();
    toast(saved ? 'Saved \u00b7 it is in the Saved screen' : 'Removed from saved');
  } catch (error) {
    if (error.status === 404) { await resync(); return; }
    toast(error.message);
  }
}

// Removing from the roster is the one press here that cannot be taken back, so it says what it
// did and where the rest of it lives: the channel and its videos leave the roster and every later
// check, and the note offers YouTube's own page for it in a new tab. The note never says the
// subscription itself ended: this app never touches the account, so a channel removed here is still
// subscribed on youtube.com.
async function unsubscribeChannel(id) {
  const channel = chanOf(id);
  if (!channel || unsubscribing.has(id)) return; // a channel that already left has nothing left to leave
  const openVideo = state.open ? state.data.videos.find(v => v.id === state.open) : null;
  unsubscribing.add(id);
  try {
    const res = await api('/api/channels/remove', { method: 'POST', body: { id } });
    state.data = res.data;
    // The channel picker and a card under it would point at nothing.
    if (state.ch === id) state.ch = null;
    // A player on one of its videos closes with it: its marks have nothing left to land on.
    if (openVideo && openVideo.ch === id) state.open = null;
    render();
    toast('Removed from your roster \u00b7 ' + channel.name, {
      label: 'Open on YouTube',
      run: () => window.open('https://www.youtube.com/channel/' + encodeURIComponent(id), '_blank', 'noopener')
    });
  } catch (error) { toast(error.message); }
  finally { unsubscribing.delete(id); }
}

// A second press while the first is still out is the same press: the channel is already leaving.
const unsubscribing = new Set();

// A bookmark, not a mark: kept here at once, so a re-render reopens where you were, and sent to
// the library once the playhead settles — one small write, not a stream of them.
let resumeTimer = null;
function saveResume(id, seconds) {
  const video = state.data.videos.find(v => v.id === id);
  if (!video) return;
  const value = Math.max(0, Math.round(Number(seconds) || 0));
  if ((video.resume || 0) === value) return;
  video.resume = value;
  clearTimeout(resumeTimer);
  resumeTimer = setTimeout(() => {
    api('/api/position', { method: 'POST', body: { id, seconds: value } })
      .catch(() => { /* a bookmark that cannot be saved is not worth a toast */ });
  }, 500);
}

// A channel by its address rather than by a file. The server resolves it; the next check gives it
// the name its feed carries.
async function addChannelFrom(text) {
  const first = !state.data.channels.length;
  try {
    const res = await api('/api/channels/add', { method: 'POST', body: { text } });
    state.data = res.data;
    state.error = '';
    render();
    toast(res.report.added
      ? 'Added ' + res.report.name
      : res.report.name + ' is already on the roster');
    // The first channel on an empty library is the whole point of first run: ask it for its
    // videos at once, so New has something to show without a reload.
    if (first && res.report.added) check();
  } catch (error) { toast(error.message); }
}

async function saveSettings(patch) {
  try {
    const res = await api('/api/settings', { method: 'POST', body: patch });
    state.data = res.data;
    render();
  } catch (error) { toast(error.message); }
}

async function check(only) {
  if (state.checking || !state.data.channels.length) return;
  state.checking = true;
  state.progress = { done: 0, total: only ? only.length : state.data.channels.length };
  state.error = '';
  let added = 0;
  render();
  try {
    const res = await apiStream('/api/refresh', progress => {
      state.progress = progress;
      paintProgress();
    }, only ? { only } : {});
    state.data = res.data;
    added = res.report.added;
    const failed = res.report.errors.length;
    if (res.report.added) toast(res.report.added + ' new video' + (res.report.added === 1 ? '' : 's'));
    else if (failed) toast(failed + ' of ' + state.data.channels.length + ' channels could not be checked');
    else toast('Nothing new');
  } catch (error) {
    state.error = error.message;
    toast(error.message);
  }
  state.checking = false;
  scheduleRefresh();
  render();
  if (added && (state.tab === 'new' || state.tab === 'all')) window.scrollTo(0, 0);
}

async function importRoster(file) {
  try {
    const text = await file.text();
    const res = await api('/api/roster', { method: 'POST', body: { text, filename: file.name } });
    state.data = res.data;
    state.open = null;
    state.error = '';
    state.notice = 'Imported ' + res.report.channels + ' channels' +
      (res.report.skipped ? '; ' + res.report.skipped + ' rows had no channel id and were skipped.' : '.');
    render();
    toast('Imported ' + res.report.channels + ' channels');
    if (state.data.settings.refreshOnOpen) check();
  } catch (error) {
    state.error = error.message;
    toast(error.message);
    render();
  }
}

async function applyRestore() {
  const pending = state.pendingRestore;
  if (!pending) return;
  try {
    const res = await api('/api/import', { method: 'POST', body: { text: pending.text } });
    state.data = res.data;
    state.open = null;
    state.pendingRestore = null;
    state.notice = 'Restored ' + res.data.channels.length + ' channels and ' + res.data.videos.length + ' videos.';
    state.error = '';
    render();
    toast('Backup restored');
  } catch (error) {
    state.error = error.message;
    toast(error.message);
    render();
  }
}

async function applySnapshot() {
  try {
    const res = await api('/api/snapshots/restore', { method: 'POST' });
    state.data = res.data;
    state.open = null;
    state.pendingSnapshot = false;
    state.notice = 'Brought back the copy from the start of ' + snapshotDay(res.restoredFrom) + '.';
    state.error = '';
    render();
    toast('The day\u2019s copy is back');
  } catch (error) { toast(error.message); }
}

async function applyReset() {
  try {
    const res = await api('/api/reset', { method: 'POST' });
    state.data = res.data;
    state.open = null;
    state.pendingReset = false;
    state.pendingRestore = null;
    state.notice = '';
    state.error = '';
    state.tab = 'new';
    render();
    toast('Everything erased');
  } catch (error) { toast(error.message); }
}

// ---------- events ----------
document.addEventListener('click', event => {
  const tab = event.target.closest('[data-tab]');
  if (tab) { switchTab(tab.dataset.tab); return; }

  const refresh = event.target.closest('[data-refresh]');
  if (refresh) { check(); return; }

  const saveButton = event.target.closest('[data-save]');
  if (saveButton) {
    markSaved(saveButton.dataset.save, saveButton.getAttribute('aria-pressed') !== 'true');
    return;
  }

  const unsubButton = event.target.closest('[data-unsub]');
  if (unsubButton) {
    state.menu = null;
    unsubscribeChannel(unsubButton.dataset.unsub);
    return;
  }

  const moreButton = event.target.closest('[data-more]');
  if (moreButton) { openMenu(moreButton.dataset.more, moreButton); return; }

  const menuClose = event.target.closest('[data-menu-close]');
  if (menuClose) { closeMenu(); return; }

  const menuOpen = event.target.closest('[data-menu-open]');
  if (menuOpen) {
    const id = menuOpen.dataset.menuOpen;
    closeMenu();
    window.open('https://www.youtube.com/watch?v=' + encodeURIComponent(id), '_blank', 'noopener');
    return;
  }

  const row = event.target.closest('[data-open]');
  if (row) {
    const id = row.dataset.open;
    state.open = state.open === id ? null : id;
    if (state.open) markBack();
    render();
    if (state.open) scrollToPlayer();
    return;
  }

  const showPlaying = event.target.closest('[data-dock-show]');
  if (showPlaying) { scrollToPlayer(); return; }

  const closePlayer = event.target.closest('[data-close-player]');
  if (closePlayer) { state.open = null; render(); return; }

  const markall = event.target.closest('[data-markall]');
  if (markall) {
    const ids = newestPerChannel().filter(v => !(state.data.settings.hideWatched && v.watched)).map(v => v.id);
    api('/api/watched-all', { method: 'POST', body: { ids } })
      .then(res => {
        state.data = res.data;
        state.open = null;
        render();
        const marks = res.changed || [];
        // One press can empty the screen when watched videos are hidden, so the press that did it
        // is the one that offers to take it back.
        toast('Marked ' + marks.length + ' watched', marks.length
          ? { label: 'Undo', run: () => undoWatched(marks) }
          : null);
      })
      .catch(error => toast(error.message));
    return;
  }

  const toastButton = event.target.closest('[data-toast-act]');
  if (toastButton) {
    const action = toastAction;
    toastAction = null;
    $('#toast').classList.remove('show');
    if (action) action.run();
    return;
  }

  const openSheet = event.target.closest('[data-sheet]');
  if (openSheet) { setSheet(true); return; }

  const closeSheet = event.target.closest('[data-sheet-close]');
  if (closeSheet) { setSheet(false); return; }

  const pick = event.target.closest('[data-ch]');
  if (pick) {
    state.ch = pick.dataset.ch || null;
    state.showCount = 120;
    setSheet(false);
    return;
  }

  const flag = event.target.closest('[data-flag]');
  if (flag) {
    const key = flag.dataset.flag;
    if (key === 'oldestFirst') state[key] = !state[key];
    state.showCount = 120;
    render();
    return;
  }

  const more = event.target.closest('[data-more]');
  if (more) { state.showCount += 120; render(); return; }

  const snooze = event.target.closest('[data-snooze]');
  if (snooze) {
    const days = Number(snooze.dataset.days) || 0;
    api('/api/channels/snooze', { method: 'POST', body: { id: snooze.dataset.snooze, days } })
      .then(res => {
        state.data = res.data;
        render();
        toast(days ? 'Snoozed for ' + days + ' days \u00b7 every check skips it' : 'Awake again');
      })
      .catch(error => toast(error.message));
    return;
  }

  const addChannel = event.target.closest('[data-add-channel]');
  if (addChannel) {
    const input = $('#channel-add');
    const text = input ? input.value.trim() : '';
    if (!text) { toast('Paste a channel link first'); return; }
    addChannelFrom(text);
    return;
  }

  const quality = event.target.closest('[data-quality]');
  if (quality) { saveSettings({ localQuality: Number(quality.dataset.quality) }); return; }

  const retryFailed = event.target.closest('[data-retry-failed]');
  if (retryFailed) {
    const ids = failures().map(f => f.ch);
    if (!ids.length) { toast('Nothing to try again'); return; }
    switchTab('new');
    check(ids);
    return;
  }

  const clear = event.target.closest('[data-clear]');
  if (clear) {
    state.q = '';
    // Saved carries no channel filter, so clearing its search must leave Everything's alone.
    if (clear.dataset.clear !== 'search') {
      state.ch = null;
      // The two filters are filters too: "Clear filters" has to clear them or it lies. Unwatched
      // only is the saved setting, so clearing it is a change the switch on Settings shows.
      state.oldestFirst = false;
      state.showCount = 120;
      if (state.data.settings.hideWatched) { saveSettings({ hideWatched: false }); return; }
    }
    render();
    return;
  }

  const goto = event.target.closest('[data-goto]');
  if (goto) { switchTab(goto.dataset.goto); return; }

  // A jump in Settings is its own press, not a link: it moves the view and leaves the screen, the
  // search and the history marker as they are. The section's top goes under the header, and focus
  // goes with it so the keyboard carries on from there.
  const jump = event.target.closest('[data-jump]');
  if (jump) {
    const target = document.getElementById(jump.dataset.jump);
    if (!target) return;
    const head = $('.masthead').getBoundingClientRect().height;
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const top = window.scrollY + target.getBoundingClientRect().top - head - 12;
    window.scrollTo({ top: Math.max(0, top), behavior: still ? 'auto' : 'smooth' });
    target.setAttribute('tabindex', '-1');
    target.focus({ preventScroll: true });
    return;
  }

  const toggle = event.target.closest('[data-set]');
  if (toggle) {
    const key = toggle.dataset.set;
    saveSettings({ [key]: !state.data.settings[key] });
    return;
  }

  const source = event.target.closest('[data-source]');
  if (source) { saveSettings({ player: source.dataset.source }); return; }

  const importButton = event.target.closest('[data-import]');
  if (importButton) { const input = $('#roster-file'); if (input) input.click(); return; }

  const exportButton = event.target.closest('[data-export]');
  if (exportButton) { downloadCopy(); return; }

  const snapshotButton = event.target.closest('[data-snapshot-restore]');
  if (snapshotButton) {
    state.pendingSnapshot = true;
    state.pendingRestore = null;
    state.pendingReset = false;
    render();
    bringPrompt();
    return;
  }

  const applySnapshotButton = event.target.closest('[data-apply-snapshot]');
  if (applySnapshotButton) { applySnapshot(); return; }

  const cancelSnapshot = event.target.closest('[data-cancel-snapshot]');
  if (cancelSnapshot) { state.pendingSnapshot = false; render(); return; }

  const restoreButton = event.target.closest('[data-restore]');
  if (restoreButton) { const input = $('#restore-file'); if (input) input.click(); return; }

  const applyRestoreButton = event.target.closest('[data-apply-restore]');
  if (applyRestoreButton) { applyRestore(); return; }

  const cancelRestore = event.target.closest('[data-cancel-restore]');
  if (cancelRestore) { state.pendingRestore = null; state.notice = 'Restore cancelled \u2014 nothing changed.'; render(); return; }

  const reset = event.target.closest('[data-reset]');
  if (reset) {
    state.pendingReset = true;
    state.pendingRestore = null;
    state.pendingSnapshot = false;
    render();
    bringPrompt();
    return;
  }

  const applyResetButton = event.target.closest('[data-apply-reset]');
  if (applyResetButton) { applyReset(); return; }

  const cancelReset = event.target.closest('[data-cancel-reset]');
  if (cancelReset) { state.pendingReset = false; render(); return; }

  const remove = event.target.closest('[data-remove]');
  if (remove) {
    api('/api/channels/remove', { method: 'POST', body: { id: remove.dataset.remove } })
      .then(res => {
        state.data = res.data;
        if (state.ch === remove.dataset.remove) state.ch = null;
        state.open = null;
        render();
        toast('Channel removed');
      })
      .catch(error => toast(error.message));
  }
});

document.addEventListener('input', event => {
  const id = event.target.id;
  if (id !== 'search' && id !== 'sheet-search' && id !== 'roster-search') return;
  if (id === 'search') { state.q = event.target.value; state.showCount = 120; }
  else if (id === 'roster-search') state.rosterQ = event.target.value;
  else state.sheetQ = event.target.value;
  // The view is rebuilt on every keystroke, so the caret is put back by hand.
  const position = event.target.selectionStart;
  render();
  const again = $('#' + id);
  if (again) { again.focus(); again.setSelectionRange(position, position); }
});

document.addEventListener('change', async event => {
  if (event.target.id === 'piped-api') {
    const value = event.target.value.trim();
    if (value && /^[a-z0-9.-]{3,253}$/i.test(value)) saveSettings({ pipedApi: value });
    else if (value) toast('That does not look like a host name');
    return;
  }

  if (event.target.id === 'roster-file') {
    const file = event.target.files && event.target.files[0];
    event.target.value = '';
    if (file) importRoster(file);
    return;
  }

  if (event.target.id === 'restore-file') {
    const file = event.target.files && event.target.files[0];
    event.target.value = '';
    if (!file) return;
    try {
      const text = await file.text();
      let parsed;
      try { parsed = JSON.parse(text); } catch { throw new Error('That file is not valid JSON, so it is not a YoutubeCurator backup.'); }
      // Whether the file really is a backup is the server's call; this only needs enough to say
      // what a restore would replace.
      if (!parsed || !parsed.data || !Array.isArray(parsed.data.channels) || !Array.isArray(parsed.data.videos)) {
        throw new Error('That backup carries no library to restore.');
      }
      state.pendingRestore = {
        text,
        channels: parsed.data.channels.length,
        videos: parsed.data.videos.length,
        exportedAt: typeof parsed.exportedAt === 'string' ? Date.parse(parsed.exportedAt) : 0
      };
      state.pendingSnapshot = false;
      state.error = '';
      state.notice = '';
      render();
      bringPrompt();
    } catch (error) {
      state.pendingRestore = null;
      state.error = error.message;
      render();
      toast(error.message);
    }
  }
});

document.addEventListener('keydown', event => {
  if (event.key === 'Escape') {
    // Escape steps back one layer and never further: the More menu, then the channel list,
    // then the video, then a search, then Settings. Being on a phone with no Escape key costs
    // nothing here. What closes from a button puts focus back on that button.
    if (state.menu) {
      const id = state.menu.id;
      const dock = state.menu.dock;
      closeMenu();
      focusBack(dock ? '.dock [data-more]' : '[data-more="' + id + '"]');
      return;
    }
    if (state.sheet) { setSheet(false); focusBack('[data-sheet]'); return; }
    if (state.open) { state.open = null; render(); return; }
    if (state.q) { state.q = ''; render(); return; }
    if (state.tab === 'settings') switchTab(state.prevTab);
    return;
  }
  // Enter in the add-a-channel field is the same press as the button beside it, on New and on
  // Settings: the field is not in a form, so the key is given to the button by hand.
  if (event.key === 'Enter' && event.target && event.target.id === 'channel-add') {
    const add = $('[data-add-channel]');
    if (add) { event.preventDefault(); add.click(); }
    return;
  }
  // The three screens announce themselves as tabs, so the arrow keys move between them, all the
  // way round: left from New lands on Saved instead of stopping at the first screen.
  const tab = event.target.closest && event.target.closest('[role="tab"]');
  if (!tab || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return;
  const tabs = Array.from(document.querySelectorAll('.tabs [role="tab"]'));
  const step = event.key === 'ArrowRight' ? 1 : -1;
  const next = tabs[(tabs.indexOf(tab) + step + tabs.length) % tabs.length];
  if (!next) return;
  event.preventDefault();
  switchTab(next.dataset.tab);
  next.focus();
});

// ---------- boot ----------
(async function boot() {
  // An installed icon opens without the server: a service worker keeps the page and its files in
  // the browser's cache. The library still comes from the server, and the page says so plainly
  // when it cannot be reached. A browser that will not register one still runs the app as before.
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
  // A reload leaves the marker of whatever was open, with nothing open behind it. Drop the flag
  // without taking the entry back: only a close the reader can see should move them.
  if (history.state && history.state.back) history.replaceState(null, '');
  // A poster that does not load leaves the channel's own colour and initial behind it, rather
  // than a broken-image glyph at 16:9.
  $('#view').addEventListener('error', event => {
    if (event.target && event.target.tagName === 'IMG') event.target.remove();
  }, true);
  try {
    const res = await api('/api/state');
    state.data = res.data;
    state.meta = res.meta;
    state.player = createPlayer({
      el: $('#player'),
      onPosition: (id, seconds) => saveResume(id, seconds),
      onWatched: (id, watched) => saveWatched(id, watched),
      onNotice: toast,
      onSwitchSource: source => saveSettings({ player: source }),
      onFinished: id => finishedVideo(id)
    });
    // A library read from its old name, or a file set aside, is said out loud as well as kept in
    // Settings: nobody should have to go looking for why the library is not what they left.
    if (res.meta.storeError) { state.error = res.meta.storeError; toast(res.meta.storeError); }
    scheduleRefresh();
    render();
    if (state.data.settings.refreshOnOpen && state.data.channels.length) check();
  } catch (error) {
    state.error = error.message;
    $('#view').innerHTML = '<div class="empty"><h3>YoutubeCurator could not start</h3><p>' + esc(error.message) + '</p></div>';
  }
})();
