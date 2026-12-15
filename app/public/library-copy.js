// The library file lives on this machine. When it is gone — a rebuilt container, or the app started
// from another folder — the page's own copy puts it back: the roster, the saved videos and the
// watched marks. This module runs before the app's own script, so the copy is in place before the
// app reads the library, and it is kept in step with every change the server accepts.
const ROSTER_KEY = 'youtubecurator.roster.v1';
const MARKS_KEY = 'youtubecurator.marks.v1';
const realFetch = window.fetch.bind(window);

const cell = value => {
  const text = String(value || '');
  return /[",\n\r]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
};

// The three columns Takeout writes, so the server reads the copy as an ordinary import.
const rosterCsv = channels => 'Channel Id,Channel Url,Channel Title\n' + channels.map(c =>
  [cell(c.id), cell(c.handle ? 'https://www.youtube.com/' + c.handle : ''), cell(c.name)].join(',')
).join('\n');

// An empty roster removes the copy: removing your last channel, or a reset, is not something a
// later start should undo.
function remember(channels) {
  try {
    if (channels.length) localStorage.setItem(ROSTER_KEY, rosterCsv(channels));
    else localStorage.removeItem(ROSTER_KEY);
  } catch { /* a browser that keeps nothing still has the library file */ }
}

function kept() {
  try { return localStorage.getItem(ROSTER_KEY) || ''; } catch { return ''; }
}

// A saved video cannot be fetched again once the feed has moved past it, so its whole record goes
// into the copy, not only its id: a library rebuilt from the feed alone would be missing every save
// older than fifteen videos. The library holds at most 5000 videos, so the copy needs no cap.
function rememberMarks(videos) {
  try {
    const saved = videos.filter(v => v.saved === true)
      .map(v => ({ id: v.id, ch: v.ch, title: v.title, published: v.published, desc: v.desc || '' }));
    const watched = videos.filter(v => v.watched === true)
      .map(v => ({ id: v.id, watchedAt: v.watchedAt || '' }));
    if (saved.length || watched.length) {
      localStorage.setItem(MARKS_KEY, JSON.stringify({ saved, watched }));
    } else {
      localStorage.removeItem(MARKS_KEY);
    }
  } catch { /* a browser that keeps nothing still has the library file */ }
}

function keptMarks() {
  try {
    const value = JSON.parse(localStorage.getItem(MARKS_KEY) || 'null');
    if (!value || !Array.isArray(value.saved) || !Array.isArray(value.watched)) return null;
    return value;
  } catch { return null; }
}

function say(text) {
  const toast = document.getElementById('toast');
  if (!toast) return;
  toast.textContent = text;
  toast.classList.add('show');
  setTimeout(() => toast.classList.remove('show'), 4000);
}

// Posting a copy back and reading its answer. A copy the server will not take is no reason to fail
// the start, so a refusal or a dead connection is only a missing number in the message.
async function post(route, body) {
  try {
    const res = await realFetch(route, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
    return res.ok ? await res.json() : null;
  } catch { return null; }
}

// An empty library is what a lost file looks like. The copies settle it: the roster first, so a
// saved video has its channel back, then the marks. Both are in place before the app reads
// anything, and one message says what came back.
const ready = (async () => {
  const copy = kept();
  const marks = keptMarks();
  if (!copy && !marks) return;
  const before = await realFetch('/api/state').then(res => res.json()).catch(() => null);
  if (!before || !before.data) return;

  const back = [];
  if (copy && !before.data.channels.length) {
    const answer = await post('/api/roster', { text: copy });
    if (answer) {
      const channels = answer.report.channels;
      back.push(channels + ' channel' + (channels === 1 ? '' : 's'));
    }
  }
  if (marks && !before.data.videos.length) {
    const answer = await post('/api/marks/restore', marks);
    if (answer) {
      if (answer.report.saved) back.push(answer.report.saved + ' saved');
      if (answer.report.watched) back.push(answer.report.watched + ' watched');
    }
  }
  if (back.length) say('Your library came back: ' + back.join(', '));
})();

// Every answer to a change carries the library it left behind, and that library is the copy now. The
// streamed check is left alone: its answer arrives as lines, not as one object.
window.fetch = async (input, init) => {
  await ready;
  const answer = await realFetch(input, init);
  const url = typeof input === 'string' ? input : '';
  const method = String((init && init.method) || 'GET').toUpperCase();
  if (answer.ok && method === 'POST' && url.startsWith('/api/') && url !== '/api/refresh') {
    answer.clone().json()
      .then(body => {
        if (!body || !body.data) return;
        if (Array.isArray(body.data.channels)) remember(body.data.channels);
        if (Array.isArray(body.data.videos)) rememberMarks(body.data.videos);
      })
      .catch(() => { /* an answer that carries no library */ });
  }
  return answer;
};
