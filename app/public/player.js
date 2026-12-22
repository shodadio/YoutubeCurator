// The player: three sources, and SponsorBlock's skip made visible.
//
// One player belongs to the whole session. Its box stays in the page, and the video changes
// inside it: a YouTube iframe is built once and loaded again, and a plain video keeps its
// element and takes a new stream. Rebuilding the iframe for every card is what loses the
// browser's permission to play the next one with sound.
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

export function createPlayer({ el, onWatched, onNotice, onSwitchSource, onFinished, onPosition }) {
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
  let isOpen = false;
  let current = null;
  let settings = {};
  let ytdlp = false;
  let seq = 0;
  let yt = null;
  let ytReady = false;
  let ytVideoLoaded = '';
  let ytPending = null;
  let ytTimer = null;
  let fallbackTimer = null;
  let fallbackNoticed = false;
  let mutedTried = false;
  let startedOnce = false;
  let rolled = false;
  let lastTime = 0;
  let reachedResume = false;

  el.innerHTML =
    '<div class="stage">' +
      '<div class="frame media">' +
        '<div class="yt-box"><div class="yt-host"></div></div>' +
        '<video class="video" controls playsinline hidden></video>' +
      '</div>' +
      '<div class="frame stage-note" hidden></div>' +
    '</div>' +
    '<div class="strip"></div>' +
    '<p class="datanote sponsor-note" hidden></p>' +
    '<div class="chain"></div>' +
    '<div class="actions">' +
      '<button class="btn primary" data-act="watch">Mark watched</button>' +
      // The panel's own marks, on the side a card keeps them: Save and the More menu stay in
      // reach while the video plays. Open on YouTube sits in the More menu with the channel
      // removal, and opens a new window so closing it returns here where you left off.
      '<span class="row-acts player-acts">' +
        '<button class="row-save" data-save="" aria-pressed="false" aria-label="Save this video">' +
          '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
            'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
            '<path d="M7 4.5h10a1 1 0 0 1 1 1v15L12 16.5l-6 4v-15a1 1 0 0 1 1-1z"/>' +
          '</svg>' +
        '</button>' +
        '<button class="row-more" data-more="" aria-haspopup="menu" aria-expanded="false" aria-label="More">' +
          '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">' +
            '<circle cx="12" cy="5" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="12" cy="19" r="1.7"/>' +
          '</svg>' +
        '</button>' +
      '</span>' +
    '</div>' +
    '<p class="datanote resume-note" hidden></p>';

  const stage = el.querySelector('.stage');
  const ytBox = el.querySelector('.yt-box');
  const videoEl = stage.querySelector('video');
  const stageNote = el.querySelector('.stage-note');
  const strip = el.querySelector('.strip');
  const note = el.querySelector('.sponsor-note');
  const chain = el.querySelector('.chain');
  const resumeNote = el.querySelector('.resume-note');
  const watchButton = el.querySelector('[data-act="watch"]');
  const saveButton = el.querySelector('[data-save]');
  const moreButton = el.querySelector('[data-more]');

  // ---- the playhead ----
  // The library is told where this stopped, not every second: pausing, finishing and closing are
  // the three moments it matters, and each one is a single small request.
  function report() {
    if (!onPosition || !current) return;
    try { onPosition(current.id, lastTime); } catch { /* a bookmark that cannot be sent is not a failure */ }
  }

  // True only when something actually took the jump, so a player that cannot seek can say so
  // instead of leaving a button that does nothing.
  function seekTo(seconds) {
    if (videoEl && !videoEl.hidden && typeof videoEl.currentTime === 'number') {
      videoEl.currentTime = seconds;
      return true;
    }
    if (yt && typeof yt.seekTo === 'function') {
      try { yt.seekTo(seconds, true); return true; } catch { return false; }
    }
    return false;
  }

  // A bookmark in the last seconds of a video is the same as finishing it.
  const canResume = duration => lastTime > 0 && (!duration || lastTime < duration - RESUME_END);

  function paintResume() {
    if (!resumeNote) return;
    if (lastTime > 0) {
      resumeNote.innerHTML = 'Continuing from ' + fmtTime(lastTime) +
        ' <button class="tlink" data-act="restart">Start over</button>';
      resumeNote.hidden = false;
    } else {
      resumeNote.innerHTML = '';
      resumeNote.hidden = true;
    }
  }

  function dropResume() {
    lastTime = 0;
    paintResume();
  }

  // The note goes away only once the playhead has been past the bookmark and come back to the
  // opening seconds. A player that reports zero while it is still seeking must not erase the
  // bookmark it was about to honour.
  function notePlayed() {
    if (lastTime >= RESUME_MIN) { reachedResume = true; return; }
    if (reachedResume) dropResume();
  }

  function paintActions() {
    if (!current) return;
    watchButton.textContent = current.watched ? 'Mark unwatched' : 'Mark watched';
    const saved = current.saved === true;
    saveButton.dataset.save = current.id;
    saveButton.setAttribute('aria-pressed', String(saved));
    saveButton.setAttribute('aria-label', saved ? 'Remove from saved' : 'Save this video');
    const icon = saveButton.querySelector('svg');
    if (icon) icon.setAttribute('fill', saved ? 'currentColor' : 'none');
    moreButton.dataset.more = current.id;
    moreButton.setAttribute('aria-label', 'More for ' + current.title);
  }

  function paintChrome() {
    if (!current) { el.hidden = true; return; }
    el.hidden = !isOpen;
    paintActions();
    paintResume();
    paintNote();
  }

  // ---------- sponsorblock ----------
  function duration() {
    if (state.liveDur) return state.liveDur;
    const last = state.segments.reduce((max, s) => Math.max(max, s.end), 0);
    return Math.max(last + 60, 60);
  }

  function sponsorText() {
    if (!current) return '';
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
    if (seekTo(target)) onNotice('Jumped into the sponsor read');
    else onNotice('The player is not ready yet \u2014 start it, then jump.');
  });

  function loadSponsor(id, my) {
    state.segments = [];
    state.segState = 'loading';
    state.skipped = 0;
    state.skippedSegs = [];
    state.seek = null;
    state.seekStuck = null;
    paintStrip();
    paintNote();
    fetch('https://sponsor.ajay.app/api/skipSegments?videoID=' + encodeURIComponent(id))
      .then(res => (res.status === 404 ? [] : res.json()))
      .then(list => {
        if (destroyed || !isOpen || my !== seq || !current || current.id !== id) return;
        state.segments = (Array.isArray(list) ? list : []).map(s => ({ start: s.segment[0], end: s.segment[1], category: s.category }));
        state.segState = state.segments.length ? 'ready' : 'none';
        paintStrip();
        paintNote();
      })
      .catch(() => {
        if (destroyed || !isOpen || my !== seq || !current || current.id !== id) return;
        state.segState = 'error';
        paintNote();
      });
  }

  // ---------- auto-roll ----------
  // A video ended. The player reports that and nothing more: the caller knows the list and the
  // setting, so it decides whether the next card opens. Only once per video.
  function rollOn() {
    if (rolled) return;
    rolled = true;
    // Step out of the player's own callback before the next one is opened and drawn.
    setTimeout(() => { if (!destroyed && isOpen && current) onFinished(current.id); }, 0);
  }

  // ---------- stage ----------
  function showStageNote(html) {
    stageNote.innerHTML = html;
    stageNote.hidden = !html;
  }

  function hideStageNote() {
    stageNote.innerHTML = '';
    stageNote.hidden = true;
  }

  function showError(message, withRetry) {
    showStageNote('<span class="glyph">!</span><span class="note">' + esc(message) + '</span>' +
      (withRetry ? '<button class="btn" data-act="retry">Ask again</button>' : '') +
      '<button class="btn" data-act="use-youtube">Use the YouTube source</button>');
  }

  // ---------- starting the roll ----------
  // A browser may refuse to start a video with sound when it was not opened by a click. Muted
  // playback is always allowed, so the first start of a source is retried with the sound off and
  // the reader is told, instead of the roll stopping on a paused frame. On the one YouTube player
  // the permission from the reader's play is kept, so the note becomes rare.
  const MUTED_NOTE = 'The browser blocked the sound, so this one starts muted \u2014 turn it up in the player.';

  function playingNow() {
    if (yt && !ytBox.hidden && typeof yt.getPlayerState === 'function') {
      try {
        // Buffering is not playing: a refused start can sit at that state forever, and counting
        // it as playing is what leaves the roll waiting for a press.
        const now = yt.getPlayerState();
        return now === 1;
      } catch { return false; }
    }
    return Boolean(videoEl) && !videoEl.hidden && !videoEl.paused && !videoEl.ended;
  }

  function mutedStart() {
    if (destroyed || mutedTried || startedOnce) return;
    mutedTried = true;
    if (yt && !ytBox.hidden && typeof yt.mute === 'function') {
      try { yt.mute(); yt.playVideo(); } catch { /* nothing left to try */ }
      onNotice(MUTED_NOTE);
      return;
    }
    if (!videoEl || videoEl.hidden) return;
    videoEl.muted = true;
    onNotice(MUTED_NOTE);
    const again = videoEl.play();
    if (again && typeof again.catch === 'function') again.catch(() => { /* the reader can press play */ });
  }

  // Only a video the roll opened by itself is checked. If it has never played a moment later,
  // the start was refused rather than slow — and a video the reader paused in that moment is
  // left alone, because it has played.
  function checkStart() {
    setTimeout(() => { if (!destroyed && isOpen && !startedOnce && !playingNow()) mutedStart(); }, 1500);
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

  function readYouTubeDuration() {
    if (!yt || typeof yt.getDuration !== 'function') return;
    try {
      const reported = yt.getDuration();
      if (typeof reported === 'number' && Number.isFinite(reported) && reported > 0) {
        state.liveDur = reported;
        paintStrip();
      }
    } catch { /* the player is not ready */ }
  }

  // Load the current video into the one YouTube player. A manual open waits for the reader's
  // play; the roll's next video starts on its own, with the permission already given.
  function loadYouTubeVideo(beginPlay, startAt) {
    if (!yt || !ytReady || !current) return;
    const from = lastTime > 0 ? lastTime : (startAt >= RESUME_MIN ? Math.round(startAt) : 0);
    ytVideoLoaded = current.id;
    if (beginPlay) {
      try { yt.loadVideoById(current.id, from || undefined); } catch { /* nothing left to try */ }
      checkStart();
    } else {
      try { yt.cueVideoById(current.id, from || undefined); } catch { /* nothing left to try */ }
    }
  }

  function mountYouTube(my, beginPlay, startAt) {
    if (!current) return;
    if (yt) {
      ytPending = { beginPlay, startAt };
      if (ytReady) loadYouTubeVideo(beginPlay, startAt);
      return;
    }
    if (fallbackTimer) { clearTimeout(fallbackTimer); fallbackTimer = null; }
    ytBox.innerHTML = '<div class="yt-host"></div>';
    const host = ytBox.querySelector('.yt-host');
    ytPending = { beginPlay, startAt };
    loadYouTubeApi().then(() => {
      if (destroyed || !isOpen || my !== seq || !current || yt) return;
      ytVideoLoaded = current.id;
      ytReady = false;
      yt = new YT.Player(host, {
        host: 'https://www.youtube-nocookie.com',
        videoId: ytVideoLoaded,
        // autoplay only when the roll just moved here, and it is the only start asked for:
        // YouTube starts the player itself, so a play call here as well would say the same
        // thing twice.
        playerVars: { rel: 0, playsinline: 1, autoplay: beginPlay ? 1 : 0 },
        events: {
          onReady: () => {
            if (destroyed || !isOpen) return;
            ytReady = true;
            if (fallbackTimer) { clearTimeout(fallbackTimer); fallbackTimer = null; }
            readYouTubeDuration();
            startTick();
            const pending = ytPending || { beginPlay: false, startAt: lastTime };
            ytPending = null;
            loadYouTubeVideo(pending.beginPlay, pending.startAt);
          },
          onStateChange: event => {
            if (destroyed || !isOpen) return;
            // Only real playback counts as started. Buffering can arrive while a refused
            // autoplay sits on its poster, and treating that as a start would skip the muted
            // retry and leave the roll paused.
            if (event.data === 1) { startedOnce = true; startTick(); keepAwake(true); readYouTubeDuration(); }
            else if (event.data === 3) { startTick(); readYouTubeDuration(); }
            else if (event.data === 2) { keepAwake(false); report(); }
            else if (event.data === 0) { keepAwake(false); stopTick(); dropResume(); report(); rollOn(); }
          }
        }
      });
    });
    // If youtube.com's script never arrives, a plain embed still shows the video; only the
    // skip and the roll are lost, and that is said out loud once rather than hidden.
    fallbackTimer = setTimeout(() => {
      if (destroyed || !isOpen || my !== seq || !current || yt) return;
      const from = lastTime;
      ytBox.innerHTML = '<iframe class="video" allowfullscreen allow="autoplay; encrypted-media; picture-in-picture" ' +
        'src="https://www.youtube-nocookie.com/embed/' + current.id + '?rel=0' +
        (beginPlay ? '&autoplay=1' : '') + (from ? '&start=' + from : '') + '"></iframe>';
      dropResume();
      if (!fallbackNoticed) {
        fallbackNoticed = true;
        onNotice('Player API unavailable \u2014 playing the plain embed; skips will not fire here.');
      }
    }, 8000);
  }

  function setVideoSource(url, my, beginPlay) {
    if (destroyed || !isOpen || my !== seq || !current) return;
    hideStageNote();
    ytBox.hidden = true;
    videoEl.hidden = false;
    videoEl.pause();
    videoEl.src = url;
    if (beginPlay) {
      const started = videoEl.play();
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

  videoEl.addEventListener('loadedmetadata', () => {
    if (!isOpen || destroyed || !current || videoEl.hidden) return;
    if (Number.isFinite(videoEl.duration) && videoEl.duration > 0) { state.liveDur = videoEl.duration; paintStrip(); }
    if (canResume(videoEl.duration)) { try { videoEl.currentTime = lastTime; } catch { dropResume(); } }
    else dropResume();
  });
  videoEl.addEventListener('playing', () => { if (isOpen) { startedOnce = true; keepAwake(true); } });
  videoEl.addEventListener('timeupdate', () => {
    if (!isOpen || videoEl.hidden) return;
    lastTime = Math.round(videoEl.currentTime);
    notePlayed();
    drawHead(videoEl.currentTime);
    skipAt(videoEl.currentTime, seconds => { videoEl.currentTime = seconds; });
  });
  // Pausing is the moment the reader is most likely to leave: hand the playhead back then.
  videoEl.addEventListener('pause', () => { keepAwake(false); if (isOpen && !videoEl.ended) report(); });
  videoEl.addEventListener('ended', () => {
    if (!isOpen) return;
    keepAwake(false); dropResume(); report(); rollOn();
  });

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

  async function mountPiped(my, beginPlay) {
    if (!current) return;
    state.attempts = [];
    showStageNote('<span class="note">Asking the public servers for a stream\u2026</span>');

    const id = current.id;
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
      const result = await askInstance(host, id);
      if (destroyed || !isOpen || my !== seq) return;
      if (result.url) {
        attempt.state = 'ok';
        attempt.note = result.note;
        lastGoodHost = host;
        deadHosts.delete(host);
        paintChain();
        setVideoSource(result.url, my, beginPlay);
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

  async function mountLocal(my, beginPlay) {
    if (!current) return;
    if (!ytdlp) {
      showError('The helper program yt-dlp is not installed on this machine, so the local stream cannot be played.', false);
      return;
    }
    const id = current.id;
    showStageNote('<span class="note">Asking the helper program on this machine\u2026</span>');
    const res = await fetch('/api/stream?id=' + encodeURIComponent(id))
      .then(r => r.json().catch(() => ({})))
      .catch(() => ({}));
    if (destroyed || !isOpen || my !== seq) return;
    if (res.url) setVideoSource(res.url, my, beginPlay);
    else showError(res.error || 'The helper program returned nothing.', false);
  }

  function startSource(my, beginPlay, startAt) {
    if (!current || my !== seq) return;
    hideStageNote();
    const source = settings.player === 'piped' ? 'piped' : settings.player === 'local' ? 'local' : 'youtube';
    if (source === 'youtube') {
      videoEl.pause();
      videoEl.hidden = true;
      ytBox.hidden = false;
      mountYouTube(my, beginPlay, startAt);
      return;
    }
    if (yt) { try { if (typeof yt.pauseVideo === 'function') yt.pauseVideo(); } catch { /* already stopped */ } }
    ytBox.hidden = true;
    videoEl.hidden = false;
    if (source === 'piped') mountPiped(my, beginPlay);
    else mountLocal(my, beginPlay);
  }

  // Open a video in the one player. Replaying the one already on screen, or changing only a
  // setting, keeps the iframe and the stream where they are; a new video loads in their place.
  function open(video, options = {}) {
    if (destroyed || !video) return;
    const nextSettings = options.settings || settings;
    const nextYtdlp = options.ytdlp !== undefined ? options.ytdlp : ytdlp;
    const beginPlay = options.beginPlay === true;
    const passedStart = Number.isFinite(options.startAt) ? options.startAt : 0;
    const sameSource = isOpen && current && current.id === video.id &&
      settings.player === (nextSettings.player || 'youtube');

    if (sameSource && !beginPlay) {
      settings = nextSettings;
      ytdlp = nextYtdlp;
      current = video;
      if (lastTime === 0 && passedStart >= RESUME_MIN) lastTime = Math.round(passedStart);
      paintChrome();
      if (settings.sponsorBlock !== undefined) paintStrip();
      return;
    }

    if (isOpen && current && (current.id !== video.id || settings.player !== nextSettings.player)) report();

    current = video;
    settings = nextSettings;
    ytdlp = nextYtdlp;
    isOpen = true;
    el.hidden = false;
    const startAt = video.resume || passedStart;
    lastTime = startAt >= RESUME_MIN ? Math.round(startAt) : 0;
    reachedResume = false;
    mutedTried = false;
    startedOnce = false;
    rolled = false;
    if (fallbackTimer) { clearTimeout(fallbackTimer); fallbackTimer = null; }

    const my = ++seq;
    state.segments = [];
    state.segState = 'loading';
    state.skipped = 0;
    state.skippedSegs = [];
    state.seek = null;
    state.seekStuck = null;
    state.liveDur = 0;
    state.attempts = [];
    strip.innerHTML = '';
    chain.innerHTML = '';
    note.hidden = true;
    resumeNote.hidden = true;
    paintChrome();
    startSource(my, beginPlay, startAt);
    loadSponsor(video.id, my);
  }

  function close() {
    if (isOpen && current) report();
    isOpen = false;
    seq += 1;
    if (fallbackTimer) { clearTimeout(fallbackTimer); fallbackTimer = null; }
    if (yt && typeof yt.stopVideo === 'function') { try { yt.stopVideo(); } catch { /* already stopped */ } }
    if (videoEl) videoEl.pause();
    stopTick();
    keepAwake(false);
    current = null;
    el.hidden = true;
    strip.innerHTML = '';
    chain.innerHTML = '';
    note.hidden = true;
    resumeNote.hidden = true;
    hideStageNote();
  }

  el.addEventListener('click', event => {
    const button = event.target.closest('[data-act]');
    if (!button) return;
    const act = button.dataset.act;
    if (act === 'watch') { if (current) onWatched(current.id, !current.watched); }
    // The note goes away when the playhead really is back at the start, not when the button is
    // pressed: a player that ignores the seek would otherwise say "started over" and not be.
    else if (act === 'restart') {
      if (!seekTo(0)) onNotice('This player cannot jump back to the start \u2014 reload the page, or pick another source.');
    }
    else if (act === 'retry') {
      const my = seq;
      hideStageNote();
      mountPiped(my, false);
    }
    else if (act === 'use-youtube') onSwitchSource('youtube');
  });

  el.hidden = true;

  return {
    open,
    close,
    // Marking watched from inside the player must not reload it, so the label is updated in
    // place instead of rebuilding everything.
    setWatched(watched) {
      if (!current) return;
      current.watched = watched;
      paintActions();
    },
    // The same in-place flip for a save, so the video does not restart under you.
    setSaved(saved) {
      if (!current) return;
      current.saved = saved;
      paintActions();
    },
    destroy() {
      if (destroyed) return;
      close();
      destroyed = true;
      if (yt && typeof yt.destroy === 'function') { try { yt.destroy(); } catch { /* already gone */ } }
      yt = null;
      el.innerHTML = '';
    }
  };
}
