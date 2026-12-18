// The local source: yt-dlp asks YouTube for a stream URL from this machine, and the browser
// plays it directly. No iframe, so there is no ad-bearing player to block.
import { spawn } from 'node:child_process';
import { isVideoId } from './common.js';

export function ytdlpAvailable(bin = 'yt-dlp') {
  return new Promise(resolve => {
    let child;
    try { child = spawn(bin, ['--version']); }
    catch { resolve(false); return; }
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* already gone */ } resolve(false); }, 4000);
    child.on('error', () => { clearTimeout(timer); resolve(false); });
    child.on('close', code => { clearTimeout(timer); resolve(code === 0); });
  });
}

// What to ask yt-dlp for. A phone does not need a file larger than its own screen, so the height is
// capped unless the reader asked for the best there is (0).
function formatFor(quality) {
  const height = Number(quality);
  if (!Number.isFinite(height) || height <= 0) return 'best[ext=mp4]/best';
  const cap = 'best[height<=' + Math.round(height) + ']';
  return cap + '[ext=mp4]/' + cap + '/best[ext=mp4]/best';
}

export function resolveStream(id, { bin = 'yt-dlp', timeout = 20000, quality = 1080 } = {}) {
  if (!isVideoId(id)) {
    return Promise.resolve({ error: 'That is not a video id.', code: 'bad-id' });
  }
  return new Promise(resolve => {
    let settled = false;
    const finish = value => { if (!settled) { settled = true; resolve(value); } };
    let child;
    try {
      child = spawn(bin, [
        '--extractor-args', 'youtube:player_client=web_embedded',
        '-g', '-f', formatFor(quality),
        'https://youtu.be/' + id
      ]);
    } catch {
      finish({ error: 'The helper program yt-dlp is not installed, or this computer cannot find it.', code: 'missing' });
      return;
    }
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      finish({ error: 'The helper program took longer than ' + Math.round(timeout / 1000) + 's', code: 'timeout' });
    }, timeout);
    child.on('error', error => {
      clearTimeout(timer);
      finish({
        error: error.code === 'ENOENT'
          ? 'The helper program yt-dlp is not installed, or this computer cannot find it.'
          : 'The helper program could not be started',
        code: 'missing'
      });
    });
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { err += chunk; });
    child.on('close', code => {
      clearTimeout(timer);
      const url = out.split('\n').map(line => line.trim()).find(line => /^https?:\/\//.test(line));
      if (code === 0 && url) { finish({ url }); return; }
      const last = err.trim().split('\n').filter(Boolean).pop() || 'The helper program returned nothing';
      finish({ error: last.slice(0, 300), code: 'failed' });
    });
  });
}
