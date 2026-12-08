// The roster is kept in this browser as well as in the library file. Importing writes it to the
// file, which is where it belongs — but a rebuilt container, or the app started from another
// folder, opens on a library with no roster at all, and asking for the same file again is the one
// thing this app should never need.
//
// This module is loaded before the app's own script. It puts the copy back before the app is
// allowed to read the library, then keeps the copy in step with every change the server accepts.
const KEY = 'youtubecurator.roster.v1';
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
    if (channels.length) localStorage.setItem(KEY, rosterCsv(channels));
    else localStorage.removeItem(KEY);
  } catch { /* a browser that keeps nothing still has the library file */ }
}

function kept() {
  try { return localStorage.getItem(KEY) || ''; } catch { return ''; }
}

function say(text) {
  const toast = document.getElementById('toast');
  if (!toast) return;
  toast.textContent = text;
  toast.classList.add('show');
  setTimeout(() => toast.classList.remove('show'), 4000);
}

// An empty library is what a lost file looks like. The copy settles it: it is put back before the
// app reads anything, and the app is told how many channels came back.
const ready = (async () => {
  const copy = kept();
  if (!copy) return;
  const before = await realFetch('/api/state').then(res => res.json()).catch(() => null);
  if (!before || !before.data || before.data.channels.length) return;
  try {
    const back = await realFetch('/api/roster', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: copy })
    });
    if (!back.ok) return;
    const answer = await back.json();
    say('Your roster came back: ' + answer.report.channels + ' channels');
  } catch { /* a copy the server will not take is no reason to fail the start */ }
})();

// Every answer to a change carries the roster it left behind, and that roster is the copy now. The
// streamed check is left alone: its answer arrives as lines, not as one object.
window.fetch = async (input, init) => {
  await ready;
  const answer = await realFetch(input, init);
  const url = typeof input === 'string' ? input : '';
  const method = String((init && init.method) || 'GET').toUpperCase();
  if (answer.ok && method === 'POST' && url.startsWith('/api/') && url !== '/api/refresh') {
    answer.clone().json()
      .then(body => {
        if (body && body.data && Array.isArray(body.data.channels)) remember(body.data.channels);
      })
      .catch(() => { /* an answer that carries no roster */ });
  }
  return answer;
};
