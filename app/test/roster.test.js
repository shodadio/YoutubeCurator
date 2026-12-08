import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCsv, parseOpml, parseRoster } from '../server/roster.js';

const A = 'UCXuqSBlHAE6Xw-yeJA0Tunw';
const B = 'UCBJycsmduvYEL83R_U4JriQ';

test('reads the Takeout CSV as written', () => {
  const csv = 'Channel Id,Channel Url,Channel Title\n' +
    `${A},http://www.youtube.com/channel/${A},Linus Tech Tips\n` +
    `${B},http://www.youtube.com/channel/${B},MKBHD\n`;
  const result = parseCsv(csv);
  assert.equal(result.channels.length, 2);
  assert.deepEqual(result.channels.map(c => c.id).sort(), [A, B].sort());
  const ltt = result.channels.find(c => c.id === A);
  assert.equal(ltt.name, 'Linus Tech Tips');
  assert.equal(result.skipped, 0);
});

test('falls back to column order when the header is localised', () => {
  const csv = 'Kanal-ID,Kanal-URL,Kanaltitel\n' +
    `${A},http://www.youtube.com/channel/${A},"Werkstatt, Teil 2"\n`;
  const result = parseCsv(csv);
  assert.equal(result.channels.length, 1);
  assert.equal(result.channels[0].name, 'Werkstatt, Teil 2');
});

test('reads a file with no header at all', () => {
  const csv = `${A},http://www.youtube.com/channel/${A},Curator Machine\n`;
  const result = parseCsv(csv);
  assert.equal(result.channels.length, 1);
  assert.equal(result.channels[0].name, 'Curator Machine');
});

test('keeps the @handle when the URL carries one', () => {
  const csv = `Channel Id,Channel Url,Channel Title\n${A},https://www.youtube.com/@LinusTechTips,Linustechtips\n`;
  assert.equal(parseCsv(csv).channels[0].handle, '@LinusTechTips');
});

test('counts rows without a usable channel id instead of keeping them', () => {
  const csv = 'Channel Id,Channel Url,Channel Title\n' +
    'not-an-id,http://example.com/Nothing\n' +
    `${A},http://www.youtube.com/channel/${A},Linus Tech Tips\n`;
  const result = parseCsv(csv);
  assert.equal(result.channels.length, 1);
  assert.equal(result.skipped, 1);
});

test('removes duplicate channel ids', () => {
  const csv = `Channel Id,Channel Url,Channel Title\n${A},,One\n${A},,One again\n`;
  assert.equal(parseCsv(csv).channels.length, 1);
});

test('reads OPML outlines', () => {
  const opml = `<?xml version="1.0"?><opml version="2.0"><body>
    <outline text="Linus Tech Tips" title="Linus Tech Tips" xmlUrl="https://www.youtube.com/feeds/videos.xml?channel_id=${A}" />
    <outline text="MKBHD" xmlUrl="https://www.youtube.com/feeds/videos.xml?channel_id=${B}" />
    <outline text="Not YouTube" xmlUrl="https://example.com/feed.xml" />
  </body></opml>`;
  const result = parseOpml(opml);
  assert.equal(result.channels.length, 2);
  assert.equal(result.skipped, 1);
});

test('decodes numeric character references in OPML titles', () => {
  const opml = '<opml><body><outline text="Tom&#8217;s &#x26; Jerry" ' +
    `xmlUrl="https://www.youtube.com/feeds/videos.xml?channel_id=${A}" /></body></opml>`;
  assert.equal(parseOpml(opml).channels[0].name, 'Tom\u2019s & Jerry');
});

test('a quoted title may run over more than one line', () => {
  const csv = 'Channel Id,Channel Url,Channel Title\n' +
    `${A},,"Line one\nLine two"\n` +
    `${B},,Second\n`;
  const result = parseCsv(csv);
  assert.equal(result.channels.length, 2);
  assert.equal(result.channels.find(c => c.id === A).name, 'Line one\nLine two');
  assert.equal(result.skipped, 0);
});

test('picks the parser from the content, not only the name', () => {
  assert.equal(parseRoster('<opml><body></body></opml>', 'export.csv').format, 'opml');
  assert.equal(parseRoster('Channel Id,Channel Url,Channel Title', 'export.xml').format, 'csv');
});
