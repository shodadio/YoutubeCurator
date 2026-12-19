// The player: three sources, and SponsorBlock's skip made visible.
//
// YouTube: the official player API on the private (nocookie) host, because an embed only
// reports its playhead through that API and a skip needs a playhead.
// Piped: a chain of public instances; the first that returns a stream wins, and every answer
// is reported, including "not asked" for hosts that already failed this session.
// Local: yt-dlp resolves a stream on this machine and a plain <video> plays it.
export const PIPED_FALLBACK = [
  'api.piped.private.coffee',
  'pipedapi.ducks.party',
  'pipedapi.adminforge.de',
  'pipedapi.kavin.rocks',
  'pipedapi.orangenet.cc',
  'pipedapi.leptons.xyz'
];
const PIPED_TIMEOUT = 7000;
// A bookmark is worth keeping past the opening seconds, and not in the closing ones.
const RESUME_MIN = 10;
const RESUME_END = 20;
const STRIP_NOTE = 'The bar is the video; the blocks are its sponsor reads. \u201cJump here\u201d puts ' +
  'the playhead inside one, so the skip happens in front of you.';

const deadHosts = new Map();
let lastGoodHost = '';
let ytApi = null;

// ---------- keeping the screen on ----------
// A video you are watching should not put the phone to sleep. The browser drops a wake lock
// whenever the page goes to the background, so it is asked for again when the page is back and
// a video is still playing. A browser without the feature just plays as before.
let wakeLock = null;
let wakePending = false;
let playing = false;
function keepAwake(on) {
  playing = on;
  if (!on) {
    const lock = wakeLock;
    wakeLock = null;
    if (lock) lock.release().catch(() => {});
    return;
  }
  if (wakeLock || wakePending || !navigator.wakeLock || document.visibilityState !== 'visible') return;
  wakePending = true;
  navigator.wakeLock.request('screen')
    .then(lock => {
      wakePending = false;
      if (!playing || document.visibilityState !== 'visible') { lock.release().catch(() => {}); return; }
      wakeLock = lock;
      lock.addEventListener('release', () => { if (wakeLock === lock) wakeLock = null; });
    })
    .catch(() => { wakePending = false; });
}
if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      if (playing) keepAwake(true);
      return;
    }
    // A hidden page loses its lock: forget it so a return asks again.
    wakeLock = null;
  });
}

const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const fmtTime = s => Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0');
const upstreamBlock = note => /LOGIN_REQUIRED|blocked anonymous watch|Sign in to confirm/i.test(String(note || ''));

function pipedChain(settings) {
  const out = [];
  const add = host => { if (host && !out.includes(host)) out.push(host); };
  add(settings.pipedApi);
  add(lastGoodHost);
  PIPED_FALLBACK.forEach(add);
  return out;
}

function loadYouTubeApi() {
  if (ytApi) return ytApi;
  ytApi = new Promise(resolve => {
    if (typeof YT !== 'undefined' && YT && YT.Player) { resolve(); return; }
    const before = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = function () {
      if (typeof before === 'function') before();
      resolve();
    };
    const tag = document.createElement('script');
    tag.src = 'https://www.youtube.com/iframe_api';
    document.head.appendChild(tag);
  });
  return ytApi;
}

function pickStream(data) {
  const usable = ((data && data.videoStreams) || []).filter(s => s && s.url && !s.videoOnly);
  const pick = usable.find(s => /mp4/.test(s.mimeType || '') && /piped/i.test(s.url)) ||
    usable.find(s => /mp4/.test(s.mimeType || '')) || usable[0];
  if (pick) return { url: pick.url, quality: pick.quality || '' };
  return { error: (data && data.message) ? String(data.message) : 'no playable stream in the reply' };
}

function askInstance(host, id) {
  return new Promise(resolve => {
    let settled = false;
    const finish = value => { if (!settled) { settled = true; resolve(value); } };
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = setTimeout(() => {
      if (controller) { try { controller.abort(); } catch { /* already done */ } }
      finish({ note: 'no answer in ' + Math.round(PIPED_TIMEOUT / 1000) + 's', dead: true });
    }, PIPED_TIMEOUT);
    fetch('https://' + host + '/streams/' + encodeURIComponent(id), controller ? { signal: controller.signal } : undefined)
      .then(res => res.json())
      .then(data => {
        clearTimeout(timer);
        const got = pickStream(data);
        finish(got.error ? { note: got.error }
          : { url: got.url, note: 'stream ready' + (got.quality ? ' \u00b7 ' + got.quality : '') });
      })
      .catch(error => {
        clearTimeout(timer);
        finish({
          note: error && error.name === 'AbortError' ? 'timed out' : 'unreachable (network or CORS)',
          dead: true
        });
      });
  });
}

export function createPlayer({ el, video, settings, ytdlp, beginPlay = false, startAt = 0,
  onWatched, onNotice, onSwitchSource, onFinished, onPosition }) {
  const state = {
    segments: [],
    segState: 'loading',
    skipped: 0,
    skippedSegs: [],
    seek: null,
    seekStuck: null,
    liveDur: 0,
    attempts: []
  };
  let destroyed = false;
  let mutedTried = false;
  let startedOnce = false;
  let yt = null;
  let ytTimer = null;
  let fallbackTimer = null;
  let rolled = false;
  // Where the playhead is, kept so pausing or closing can hand it back to the library. A few
  // seconds in is not worth a bookmark, so anything shorter than that starts at the beginning.
  let lastTime = startAt >= RESUME_MIN ? Math.round(startAt) : 0;

  el.innerHTML =
    '<div class="stage"></div>' +
    '<div class="strip"></div>' +
    '<p class="datanote sponsor-note"></p>' +
    '<div class="chain"></div>' +
    '<div class="actions">' +
      '<button class="btn primary" data-act="watch">' + (video.watched ? 'Mark unwatched' : 'Mark watched') + '</button>' +
      // The panel's own marks, on the side a card keeps them: Save and the More menu stay in
      // reach while the video plays. Open on YouTube sits in the More menu with the channel
      // removal, and opens a new window so closing it returns here where you left off.
      '<span class="row-acts player-acts">' +
        '<button class="row-save" data-save="' + esc(video.id) + '" aria-pressed="' + (video.saved === true) + '" ' +
          'aria-label="' + (video.saved === true ? 'Remove from saved' : 'Save this video') + '">' +
          '<svg viewBox="0 0 24 24" fill="' + (video.saved === true ? 'currentColor' : 'none') + '" stroke="currentColor" ' +
            'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
            '<path d="M7 4.5h10a1 1 0 0 1 1 1v15L12 16.5l-6 4v-15a1 1 0 0 1 1-1z"/>' +
          '</svg>' +
        '</button>' +
        '<button class="row-more" data-more="' + esc(video.id) + '" aria-haspopup="menu" aria-expanded="false" ' +
          'aria-label="More for ' + esc(video.title) + '">' +
          '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">' +
            '<circle cx="12" cy="5" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="12" cy="19" r="1.7"/>' +
          '</svg>' +
        '</button>' +
      '</span>' +
    '</div>' +
    (lastTime ? '<p class="datanote resume-note">Continuing from ' + fmtTime(lastTime) +
      ' <button class="tlink" data-act="restart">Start over</button></p>' : '');

  const stage = el.querySelector('.stage');
  const strip = el.querySelector('.strip');
  const note = el.querySelector('.sponsor-note');
  const chain = el.querySelector('.chain');
  const resumeNote = el.querySelector('.resume-note');

  // ---- the playhead ----
  // The library is told where this stopped, not every second: pausing, finishing and closing are
  // the three moments it matters, and each one is a single small request.
  function report() {
    if (!onPosition) return;
    try { onPosition(lastTime); } catch { /* a bookmark that cannot be sent is not a failure */ }
  }

  // True only when something actually took the jump, so a player that cannot seek can say so
  // instead of leaving a button that does nothing.
  function seekTo(seconds) {
    const media = stage.querySelector('video');
    if (media && typeof media.currentTime === 'number') { media.currentTime = seconds; return true; }
    if (yt && typeof yt.seekTo === 'function') {
      try { yt.seekTo(seconds, true); return true; } catch { return false; }
    }
    return false;
  }

  // A bookmark in the last seconds of a video is the same as finishing it.
  const canResume = duration => lastTime > 0 && (!duration || lastTime < duration - RESUME_END);

  function dropResume() {
    lastTime = 0;
    if (resumeNote) resumeNote.remove();
  }

  // The note goes away only once the playhead has been past the bookmark and come back to the
  // opening seconds. A player that reports zero while it is still seeking must not erase the
  // bookmark it was about to honour.
  let reachedResume = false;
  function notePlayed() {
    if (lastTime >= RESUME_MIN) { reachedResume = true; return; }
    if (resumeNote && reachedResume) dropResume();
  }

  // ---------- sponsorblock ----------
  function duration() {
    if (state.liveDur) return state.liveDur;
    const last = state.segments.reduce((max, s) => Math.max(max, s.end), 0);
    return Math.max(last + 60, 60);
  }

  function sponsorText() {
    if (state.segState === 'loading') return 'SponsorBlock: looking up segments\u2026';
    if (state.segState === 'error') return 'SponsorBlock: could not be reached, so nothing will be skipped.';
    if (!state.segments.length) return '';
    const total = Math.round(state.segments.reduce((sum, s) => sum + (s.end - s.start), 0));
    return 'SponsorBlock: ' + state.segments.length + ' segment' + (state.segments.length === 1 ? '' : 's') +
      ', ' + total + 's in total \u2014 ' + (settings.sponsorBlock ? 'skipping automatically' : 'skipping is off') +
      (state.skipped ? ' \u00b7 skipped ' + state.skipped + ' of ' + state.segments.length : '') +
      (state.seekStuck !== null && state.segments[state.seekStuck]
        ? ' \u00b7 the player ignored the seek at ' + fmtTime(state.segments[state.seekStuck].start) +
          ' \u2014 press play, then jump again'
        : '');
  }

  function paintNote() {
    if (destroyed) return;
    const text = sponsorText();
    note.textContent = text;
    note.hidden = !text;
  }

  function stripInner() {
    const total = duration();
    const bars = state.segments.map((s, i) => {
      const left = Math.max(0, Math.min(100, (s.start / total) * 100));
      const width = Math.max(0.8, Math.min(100 - left, ((s.end - s.start) / total) * 100));
      return '<span class="seg' + (state.skippedSegs.includes(i) ? ' is-done' : '') + '"' +
        ' style="left:' + left.toFixed(2) + '%;width:' + width.toFixed(2) + '%"' +
        ' title="' + esc((s.category || 'sponsor') + ' ' + fmtTime(s.start) + '\u2013' + fmtTime(s.end)) + '"></span>';
    }).join('');
    const rows = state.segments.map((s, i) =>
      '<button class="segrow" data-jump="' + i + '">' +
        '<span class="segtime">' + fmtTime(s.start) + '\u2013' + fmtTime(s.end) + '</span>' +
        '<span class="segcat">' + esc(s.category || 'sponsor') + '</span>' +
        '<span class="seggo">' + (state.seekStuck === i ? 'Seek ignored'
          : state.skippedSegs.includes(i) ? 'Skipped' : 'Jump here') + '</span>' +
      '</button>').join('');
    return '<div class="sb"><div class="tl">' + bars + '<i class="head"></i></div>' +
      '<div class="seglist">' + rows + '</div>' +
      '<p class="datanote">' + STRIP_NOTE + '</p></div>';
  }

  function paintStrip() {
    if (destroyed) return;
    strip.innerHTML = state.segments.length ? stripInner() : '';
  }

  function drawHead(t) {
    const head = strip.querySelector('.head');
    if (!head) return;
    const total = duration();
    head.style.left = Math.max(0, Math.min(100, (t / total) * 100)).toFixed(2) + '%';
  }

  // One seek per segment at a time. If the player ignores it, the playhead stays inside the
  // segment; after one retry the app says so instead of claiming a skip that never happened.
  function skipAt(t, seek) {
    if (!settings.sponsorBlock) return;

    const previous = state.seek;
    const was = previous ? state.segments[previous.i] : null;
    if (previous && (!was || t < was.start || t >= was.end - 0.5)) {
      state.seek = null;
      if (state.seekStuck !== null) {
        state.seekStuck = null;
        paintStrip();
        paintNote();
      }
    }

    for (let i = 0; i < state.segments.length; i += 1) {
      const segment = state.segments[i];
      if (t < segment.start || t >= segment.end - 0.5) continue;

      const now = Date.now();
      const here = state.seek && state.seek.i === i;
      if (here && now - state.seek.at < 1200) return;
      if (here && state.seek.tries >= 2) {
        if (state.seekStuck !== i) {
          state.seekStuck = i;
          paintStrip();
          paintNote();
          onNotice('The player ignored the seek \u00b7 press play, then jump again');
        }
        return;
      }

      state.seek = { i, at: now, tries: here ? state.seek.tries + 1 : 1 };
      seek(segment.end + 0.15);

      if (!state.skippedSegs.includes(i)) {
        state.skippedSegs.push(i);
        state.skipped += 1;
        paintStrip();
        paintNote();
        onNotice('Skipped sponsor \u00b7 ' + fmtTime(segment.start) + '\u2013' + fmtTime(segment.end));
      }
      return;
    }
  }

  strip.addEventListener('click', event => {
    const button = event.target.closest('[data-jump]');
    if (!button) return;
    const segment = state.segments[Number(button.dataset.jump)];
    if (!segment) return;
    const target = Math.max(0, segment.start + 0.6);
    const media = stage.querySelector('video');
    if (media && typeof media.currentTime === 'number') { media.currentTime = target; onNotice('Jumped into the sponsor read'); return; }
    if (yt && typeof yt.seekTo === 'function') { yt.seekTo(target, true); onNotice('Jumped into the sponsor read'); return; }
    onNotice('The player is not ready yet \u2014 start it, then jump.');
  });

  fetch('https://sponsor.ajay.app/api/skipSegments?videoID=' + encodeURIComponent(video.id))
    .then(res => (res.status === 404 ? [] : res.json()))
    .then(list => {
      if (destroyed) return;
      state.segments = (Array.isArray(list) ? list : []).map(s => ({ start: s.segment[0], end: s.segment[1], category: s.category }));
      state.segState = state.segments.length ? 'ready' : 'none';
      paintStrip();
      paintNote();
    })
    .catch(() => {
      if (destroyed) return;
      state.segState = 'error';
      paintNote();
    });

  // ---------- auto-roll ----------
  // A video ended. The player reports that and nothing more: the caller knows the list and the
  // setting, so it decides whether the next card opens. Only once per player.
  function rollOn() {
    if (rolled) return;
    rolled = true;
    // Step out of the player's own callback before it is torn down or re-rendered.
    setTimeout(() => { if (!destroyed) onFinished(); }, 0);
  }

  // ---------- stage ----------
  function showError(message, withRetry) {
    stage.innerHTML = '<div class="frame"><span class="glyph">!</span><span class="note">' + esc(message) + '</span>' +
      (withRetry ? '<button class="btn" data-act="retry">Ask again</button>' : '') +
      '<button class="btn" data-act="use-youtube">Use the YouTube source</button></div>';
  }

  // ---------- starting the roll ----------
  // A browser may refuse to start a video with sound when it was not opened by a click. Muted
  // playback is always allowed, so the next card in the roll is retried with the sound off and
  // the reader is told, instead of the roll stopping on a paused frame.
  const MUTED_NOTE = 'The browser blocked the sound, so this one starts muted \u2014 turn it up in the player.';

  function playingNow() {
    if (yt && typeof yt.getPlayerState === 'function') {
      try {
        // Buffering is not playing: a refused start can sit at that state forever, and counting
        // it as playing is what leaves the roll waiting for a press.
        const state = yt.getPlayerState();
        return state === 1;
      } catch { return false; }
    }
    const media = stage.querySelector('video');
    return Boolean(media) && !media.paused && !media.ended;
  }

  function mutedStart() {
    if (destroyed || mutedTried || startedOnce) return;
    mutedTried = true;
    if (yt && typeof yt.mute === 'function') {
      try { yt.mute(); yt.playVideo(); } catch { /* nothing left to try */ }
      onNotice(MUTED_NOTE);
      return;
    }
    const media = stage.querySelector('video');
    if (!media) return;
    media.muted = true;
    onNotice(MUTED_NOTE);
    const again = media.play();
    if (again && typeof again.catch === 'function') again.catch(() => { /* the reader can press play */ });
  }

  // Only a card the roll opened by itself is checked. If it has never played a moment later,
  // the start was refused rather than slow — and a video the reader paused in that moment is
  // left alone, because it has played.
  function checkStart() {
    setTimeout(() => { if (!destroyed && !startedOnce && !playingNow()) mutedStart(); }, 1500);
  }

  function startTick() {
    stopTick();
    ytTimer = setInterval(() => {
      if (!yt || typeof yt.getCurrentTime !== 'function') return;
      let t;
      try { t = yt.getCurrentTime(); } catch { return; }
      if (typeof t !== 'number' || !Number.isFinite(t)) return;
      lastTime = Math.round(t);
      notePlayed();
      drawHead(t);
      skipAt(t, seconds => { try { yt.seekTo(seconds, true); } catch { /* the player refused */ } });
    }, 250);
  }

  function stopTick() {
    if (ytTimer) { clearInterval(ytTimer); ytTimer = null; }
  }

  function mountYouTube() {
    stage.innerHTML = '<div class="frame media"><div class="yt-host"></div></div>';
    const host = stage.querySelector('.yt-host');
    loadYouTubeApi().then(() => {
      if (destroyed) return;
      yt = new YT.Player(host, {
        host: 'https://www.youtube-nocookie.com',
        videoId: video.id,
        // autoplay only when the roll just moved here, and it is the only start asked for:
        // YouTube starts the player itself, so a play call here as well would say the same
        // thing twice.
        playerVars: { rel: 0, playsinline: 1, autoplay: beginPlay ? 1 : 0 },
        events: {
          onReady: () => {
            if (fallbackTimer) clearTimeout(fallbackTimer);
            const reported = typeof yt.getDuration === 'function' ? yt.getDuration() : 0;
            if (typeof reported === 'number' && Number.isFinite(reported) && reported > 0) {
              state.liveDur = reported;
              paintStrip();
            }
            startTick();
            if (canResume(reported)) seekTo(lastTime);
            else dropResume();
            // Nothing to press here: the player was already asked to autoplay when it was
            // built. Only a refusal needs an answer, and that is the muted retry below.
            if (beginPlay) checkStart();
          },
          onStateChange: event => {
            // Only real playback counts as started. Buffering can arrive while a refused
            // autoplay sits on its poster, and treating that as a start would skip the muted
            // retry and leave the roll paused.
            if (event.data === 1) { startedOnce = true; startTick(); keepAwake(true); }
            else if (event.data === 3) startTick();
            else if (event.data === 2) { keepAwake(false); report(); }
            else if (event.data === 0) { keepAwake(false); stopTick(); dropResume(); report(); rollOn(); }
          }
        }
      });
    });
    // If youtube.com's script never arrives, a plain embed still shows the video; only the
    // skip is lost, and that is said out loud rather than hidden.
    fallbackTimer = setTimeout(() => {
      if (destroyed || yt) return;
      // The embed can still start where the bookmark is, even though nothing here can read its
      // playhead back. The note goes: a resume this player cannot show would be a promise.
      const from = lastTime;
      host.innerHTML = '<iframe class="video" allowfullscreen allow="autoplay; encrypted-media; picture-in-picture" ' +
        'src="https://www.youtube-nocookie.com/embed/' + video.id + '?rel=0' +
        (beginPlay ? '&autoplay=1' : '') + (from ? '&start=' + from : '') + '"></iframe>';
      if (resumeNote) resumeNote.remove();
      onNotice('Player API unavailable \u2014 playing the plain embed; skips will not fire here.');
    }, 8000);
  }

  function setVideoSource(url) {
    stage.innerHTML = '<div class="frame media"><video class="video" controls playsinline></video></div>';
    const media = stage.querySelector('video');
    media.addEventListener('loadedmetadata', () => {
      if (Number.isFinite(media.duration) && media.duration > 0) { state.liveDur = media.duration; paintStrip(); }
      if (canResume(media.duration)) { try { media.currentTime = lastTime; } catch { dropResume(); } }
      else dropResume();
    });
    media.addEventListener('playing', () => { startedOnce = true; keepAwake(true); });
    media.addEventListener('timeupdate', () => {
      lastTime = Math.round(media.currentTime);
      notePlayed();
      drawHead(media.currentTime);
      skipAt(media.currentTime, seconds => { media.currentTime = seconds; });
    });
    // Pausing is the moment the reader is most likely to leave: hand the playhead back then.
    media.addEventListener('pause', () => { keepAwake(false); if (!media.ended) report(); });
    media.addEventListener('ended', () => { keepAwake(false); dropResume(); report(); rollOn(); });
    media.src = url;
    if (beginPlay) {
      const started = media.play();
      if (started && typeof started.catch === 'function') {
        // A refusal is answered with muted playback; a stream that will not load shows its own
        // error instead.
        started.catch(error => {
          if (error && error.name === 'NotAllowedError') mutedStart();
        });
      }
      checkStart();
    }
  }

  function paintChain() {
    if (!state.attempts.length) { chain.innerHTML = ''; return; }
    const rows = state.attempts.map(a => {
      const cls = a.state === 'ok' ? ' ok' : a.state === 'failed' ? ' failed' : a.state === 'skipped' ? ' skipped' : '';
      const label = a.state === 'ok' ? 'used' : a.state === 'failed' ? 'said no'
        : a.state === 'skipped' ? 'not asked' : a.state === 'trying' ? 'asking\u2026' : 'next';
      const detail = a.note && a.state !== 'waiting' && a.state !== 'trying' ? ' \u2014 ' + esc(a.note) : '';
      return '<div class="attempt' + cls + '"><span class="st"></span>' +
        '<span class="host">' + esc(a.host) + '</span><span class="why">' + label + detail + '</span></div>';
    }).join('');
    const blocked = state.attempts.filter(a => a.state === 'failed' && upstreamBlock(a.note)).length;
    chain.innerHTML = '<div class="attempts">' + rows + '</div>' +
      (blocked
        ? '<p class="datanote">Those refusals are the public servers being challenged by YouTube \u2014 ' +
          'not your connection, and not your browser. The server could not fetch the video, so it had nothing to ' +
          'pass on. The YouTube source plays directly in your browser; the local stream fetches on your machine.</p>'
        : '');
  }

  async function mountPiped() {
    state.attempts = [];
    stage.innerHTML = '<div class="frame"><span class="note">Asking the public servers for a stream\u2026</span></div>';

    const hosts = pipedChain(settings);
    let askable = hosts.filter(host => !deadHosts.has(host));
    if (!askable.length) { deadHosts.clear(); askable = hosts.slice(); }
    state.attempts = hosts.map(host => (deadHosts.has(host)
      ? { host, state: 'skipped', note: 'failed earlier this session: ' + deadHosts.get(host) }
      : { host, state: 'waiting', note: '' }));
    paintChain();

    for (const host of askable) {
      const attempt = state.attempts.find(a => a.host === host);
      if (!attempt) continue;
      attempt.state = 'trying';
      paintChain();
      const result = await askInstance(host, video.id);
      if (destroyed) return;
      if (result.url) {
        attempt.state = 'ok';
        attempt.note = result.note;
        lastGoodHost = host;
        deadHosts.delete(host);
        paintChain();
        setVideoSource(result.url);
        return;
      }
      attempt.state = 'failed';
      attempt.note = result.note;
      if (result.dead) deadHosts.set(host, result.note);
      paintChain();
    }

    const blocked = state.attempts.some(a => a.state === 'failed' && upstreamBlock(a.note));
    showError(blocked
      ? 'YouTube refused each public server that answered \u2014 the block is on their server, not on your connection.'
      : 'No public server returned a stream for this video. What each one said is listed below.', true);
  }

  async function mountLocal() {
    if (!ytdlp) {
      showError('The helper program yt-dlp is not installed on this machine, so the local stream cannot be played.', false);
      return;
    }
    stage.innerHTML = '<div class="frame"><span class="note">Asking the helper program on this machine\u2026</span></div>';
    const res = await fetch('/api/stream?id=' + encodeURIComponent(video.id))
      .then(r => r.json().catch(() => ({})))
      .catch(() => ({}));
    if (destroyed) return;
    if (res.url) setVideoSource(res.url);
    else showError(res.error || 'The helper program returned nothing.', false);
  }

  function mount() {
    if (settings.player === 'piped') mountPiped();
    else if (settings.player === 'local') mountLocal();
    else mountYouTube();
  }

  el.addEventListener('click', event => {
    const button = event.target.closest('[data-act]');
    if (!button) return;
    const act = button.dataset.act;
    if (act === 'watch') onWatched(!video.watched);
    // The note goes away when the playhead really is back at the start, not when the button is
    // pressed: a player that ignores the seek would otherwise say "started over" and not be.
    else if (act === 'restart') {
      if (!seekTo(0)) onNotice('This player cannot jump back to the start \u2014 reload the page, or pick another source.');
    }
    else if (act === 'retry') mountPiped();
    else if (act === 'use-youtube') onSwitchSource('youtube');
  });

  paintNote();
  mount();

  return {
    // Marking watched from inside the player must not reload it, so the label is updated in
    // place instead of rebuilding everything.
    setWatched(watched) {
      video.watched = watched;
      const button = el.querySelector('[data-act="watch"]');
      if (button) button.textContent = watched ? 'Mark unwatched' : 'Mark watched';
    },
    // The same in-place flip for a save, so the video does not restart under you.
    setSaved(saved) {
      video.saved = saved;
      const button = el.querySelector('[data-save]');
      if (!button) return;
      button.setAttribute('aria-pressed', String(saved));
      button.setAttribute('aria-label', saved ? 'Remove from saved' : 'Save this video');
      const icon = button.querySelector('svg');
      if (icon) icon.setAttribute('fill', saved ? 'currentColor' : 'none');
    },
    destroy() {
      destroyed = true;
      keepAwake(false);
      report();
      stopTick();
      if (fallbackTimer) clearTimeout(fallbackTimer);
      if (yt && typeof yt.destroy === 'function') { try { yt.destroy(); } catch { /* already gone */ } }
      yt = null;
      el.innerHTML = '';
    }
  };
}
