// The roster arrives as a file. Takeout writes subscriptions.csv with three stable columns
// (Channel Id, Channel Url, Channel Title) and a header in the account's language; OPML is
// accepted too because plenty of people export subscriptions that way.

import { CHANNEL_ID, decodeEntities } from './common.js';

function splitCsvLine(line) {
  const cells = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') { cell += '"'; i += 1; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ',') {
      cells.push(cell);
      cell = '';
    } else {
      cell += ch;
    }
  }
  cells.push(cell);
  return cells.map(s => s.trim());
}

function handleFromUrl(url) {
  const m = /youtube\.com\/(@[A-Za-z0-9._-]+)/.exec(String(url || ''));
  return m ? m[1] : '';
}

// A CSV record ends at a newline that is not inside quotes: Takeout quotes titles, and a quoted
// title may run over more than one line. Splitting on newlines first would cut that row in two
// and silently lose it.
function splitRecords(text) {
  const records = [];
  let record = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"') { quoted = !quoted; record += ch; }
    else if (!quoted && (ch === '\n' || ch === '\r')) {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      records.push(record);
      record = '';
    } else {
      record += ch;
    }
  }
  if (record !== '') records.push(record);
  return records.filter(line => line.trim() !== '');
}

function dedupe(channels) {
  const seen = new Set();
  const out = [];
  for (const c of channels) {
    if (seen.has(c.id)) continue;
    seen.add(c.id);
    out.push(c);
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export function parseCsv(text) {
  const rows = splitRecords(String(text)).map(splitCsvLine);
  if (!rows.length) return { channels: [], skipped: 0 };

  const head = rows[0].map(cell => cell.toLowerCase());
  const at = needle => head.findIndex(cell => cell.includes(needle));
  const iId = at('channel id');
  const iUrl = at('channel url');
  const iTitle = at('channel title');
  // A localised header will not match, so a first row that is not a channel id is still a header.
  const hasHeader = iId > -1 || iUrl > -1 || iTitle > -1 || !CHANNEL_ID.test((rows[0][0] || '').trim());
  const body = hasHeader ? rows.slice(1) : rows;

  const channels = [];
  let skipped = 0;
  for (const cells of body) {
    const id = ((iId > -1 ? cells[iId] : cells[0]) || '').trim();
    if (!CHANNEL_ID.test(id)) { skipped += 1; continue; }
    const url = ((iUrl > -1 ? cells[iUrl] : cells[1]) || '').trim();
    const title = ((iTitle > -1 ? cells[iTitle] : cells[2]) || '').trim();
    channels.push({ id, name: title || id, handle: handleFromUrl(url) });
  }
  return { channels: dedupe(channels), skipped };
}

function attr(tag, name) {
  const m = new RegExp('\\b' + name + '\\s*=\\s*"([^"]*)"', 'i').exec(tag)
    || new RegExp('\\b' + name + "\\s*=\\s*'([^']*)'", 'i').exec(tag);
  return m ? decodeEntities(m[1]) : '';
}

export function parseOpml(text) {
  const channels = [];
  let skipped = 0;
  const outlines = String(text).match(/<outline\b[^>]*>/gi) || [];
  for (const tag of outlines) {
    const url = attr(tag, 'xmlUrl');
    if (!url) continue;
    const m = /[?&]channel_id=([A-Za-z0-9_-]+)/.exec(url);
    if (!m || !CHANNEL_ID.test(m[1])) { skipped += 1; continue; }
    channels.push({
      id: m[1],
      name: attr(tag, 'title') || attr(tag, 'text') || m[1],
      handle: ''
    });
  }
  return { channels: dedupe(channels), skipped };
}

export function parseRoster(text, filename = '') {
  const body = String(text || '');
  if (/<opml[\s>]/i.test(body) || /\.opml$/i.test(filename)) {
    return Object.assign(parseOpml(body), { format: 'opml' });
  }
  return Object.assign(parseCsv(body), { format: 'csv' });
}
