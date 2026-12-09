// A library left in the folder the app was started from belongs beside the app now. The fixed
// folder is where it reads and writes, but a file already in the old place is not a loss to explain
// away: it is moved, with its playheads and daily copies, before the first read.
import fs from 'node:fs';
import path from 'node:path';

// The library carried the old name until the app was renamed, and either one is a library.
const LIBRARY = ['youtubecurator.json', 'quiet.json'];
const holdsLibrary = dir => LIBRARY.some(name => fs.existsSync(path.join(dir, name)));

// Moved, not copied: a copy left behind would put the library back after someone deleted it on
// purpose. A library already in the fixed folder wins, so a move never overwrites a newer one.
// The folder itself stays where it was — it is empty, and harmless.
export function adoptLibrary(from, to) {
  if (!holdsLibrary(from) || holdsLibrary(to)) return false;
  try {
    fs.mkdirSync(to, { recursive: true });
    for (const name of fs.readdirSync(from)) {
      const target = path.join(to, name);
      if (!fs.existsSync(target)) fs.renameSync(path.join(from, name), target);
    }
    return true;
  } catch {
    return false;
  }
}
