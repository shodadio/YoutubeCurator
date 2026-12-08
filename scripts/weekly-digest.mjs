#!/usr/bin/env node
// A weekly digest, written from the roster the app already keeps.
//
// Two halves. The first follows what the tracked channels posted this week, pulls out any GitHub
// link a video carries, and reads each of those repos as it stands today. The second is a short,
// deliberately conservative list of repos the videos did not mention; the bar is "someone who does
// not write code could use this today", and a week that clears it for fewer than three says so
// rather than padding the list.
//
// No dependencies (Node 20's fetch is enough) and no keys. If a GitHub token is already in the
// environment as GITHUB_TOKEN or GH_TOKEN it is used to lift the rate limit; nothing else is read,
// and no token is ever written anywhere.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FEED_URL } from '../app/server/feed.js';
import { decodeEntities } from '../app/server/common.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const DAY = 86400000;
const WEEK = 7 * DAY;
// A busy roster can post hundreds of videos in a week. The digest lists the newest of them and says
// how many it left out, so it stays something a person reads rather than a wall of titles.
const VIDEO_CAP = 40;
const force = process.argv.includes('--force');

// The list the job follows, in the order it is looked for. The app's library is local to one machine
// and is not committed, so the job keeps its own list in the repo; the library is only a fallback
// for running it by hand where the app is set up.
const ROSTERS = ['digest-channels.json', 'app/data/youtubecurator.json', 'app/data/quiet.json'];

function readRoster() {
  for (const rel of ROSTERS) {
    const file = path.join(root, rel);
    if (!fs.existsSync(file)) continue;
    let data;
    try {
      data = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      throw new Error('The channel list at ' + rel + ' could not be read (' + error.message + ').');
    }
    const channels = (Array.isArray(data.channels) ? data.channels : [])
      .filter(c => c && typeof c.id === 'string' && /^UC[A-Za-z0-9_-]{20,24}$/.test(c.id))
      .map(c => ({ id: c.id, name: typeof c.name === 'string' && c.name.trim() ? c.name.trim() : c.id }));
    return { file: rel, channels };
  }
  throw new Error('No channel list found. Looked for ' + ROSTERS.join(' and ') + '.');
}

// ---------- the week on YouTube ----------

function tidy(raw) {
  const text = String(raw || '').trim();
  const cdata = /^<!\[CDATA\[([\s\S]*?)\]\]>$/.exec(text);
  return decodeEntities(cdata ? cdata[1] : text)
    .replace(/<[^>]+>/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Text as YouTube sent it, markup gone but links kept: a description is often nothing but a link,
// and a GitHub link is the whole point of reading one.
function plain(raw) {
  const text = String(raw || '').trim();
  const cdata = /^<!\[CDATA\[([\s\S]*?)\]\]>$/.exec(text);
  return decodeEntities(cdata ? cdata[1] : text)
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function entries(xml, channel) {
  const out = [];
  for (const part of String(xml).split('<entry>').slice(1)) {
    const body = part.split('</entry>')[0];
    const id = /<yt:videoId>([^<>\s]+)<\/yt:videoId>/.exec(body);
    if (!id) continue;
    const title = /<title>([\s\S]*?)<\/title>/.exec(body);
    const published = /<published>([^<]+)<\/published>/.exec(body);
    const description = /<media:description>([\s\S]*?)<\/media:description>/.exec(body);
    const when = published ? new Date(published[1]) : null;
    out.push({
      id: id[1].trim(),
      channel: channel.name,
      title: tidy(title ? title[1] : id[1]) || id[1].trim(),
      published: when && !Number.isNaN(when.getTime()) ? when : null,
      description: description ? plain(description[1]) : ''
    });
  }
  return out;
}

async function weekVideos(channels, since) {
  const videos = [];
  const failures = [];
  // Six at a time: enough that the whole roster is read in a couple of minutes, few enough that it
  // still looks like one person reading.
  const concurrency = 6;
  for (let i = 0; i < channels.length; i += concurrency) {
    const batch = channels.slice(i, i + concurrency);
    const settled = await Promise.all(batch.map(async channel => {
      try {
        const res = await fetch(FEED_URL(channel.id), {
          headers: { 'user-agent': 'YoutubeCurator weekly digest' }
        });
        if (!res.ok) {
          failures.push({ channel: channel.name || channel.id, why: 'the feed answered HTTP ' + res.status });
          return [];
        }
        return entries(await res.text(), channel).filter(v => v.published && v.published >= since);
      } catch (error) {
        failures.push({ channel: channel.name || channel.id, why: error.message });
        return [];
      }
    }));
    for (const found of settled) videos.push(...found);
  }
  videos.sort((a, b) => (b.published || 0) - (a.published || 0));
  return { videos, failures };
}

// ---------- the repos the videos name ----------

// Paths on github.com that are pages, not repos.
const PAGES = new Set([
  'about', 'account', 'apps', 'assets', 'blog', 'careers', 'codespaces', 'collections', 'community',
  'contact', 'copilot', 'customers', 'dashboard', 'discussions', 'education', 'enterprise', 'events',
  'explore', 'features', 'followers', 'gallery', 'git-guides', 'home', 'integrations', 'issues', 'join',
  'login', 'logout', 'marketplace', 'mobile', 'models', 'new', 'notifications', 'open-source',
  'organizations', 'orgs', 'packages', 'partners', 'personal', 'premium', 'pricing', 'pulls', 'raw',
  'readme', 'releases', 'resources', 'search', 'security', 'settings', 'signup', 'site', 'solutions',
  'sponsors', 'sponsorships', 'stars', 'topics', 'trending', 'users', 'watching', 'wiki'
]);

function reposIn(text) {
  const found = [];
  const re = /\bgithub\.com\/([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100})/g;
  let match;
  while ((match = re.exec(String(text || ''))) !== null) {
    const owner = match[1];
    const repo = match[2].replace(/\.git$/, '').replace(/[._-]+$/, '');
    if (!repo || PAGES.has(owner.toLowerCase())) continue;
    found.push(owner + '/' + repo);
  }
  return found;
}

function mentioned(videos) {
  const byRepo = new Map();
  for (const video of videos) {
    const names = new Set([
      ...reposIn(video.title),
      ...reposIn(video.description)
    ]);
    for (const name of names) {
      const known = byRepo.get(name.toLowerCase());
      if (known) {
        if (!known.videos.includes(video.id)) known.videos.push(video.id);
      } else {
        byRepo.set(name.toLowerCase(), { name, videos: [video.id] });
      }
    }
  }
  return Array.from(byRepo.values());
}

// ---------- reading a repo on GitHub ----------

const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';
const API = 'https://api.github.com';

async function gh(url, accept = 'application/vnd.github+json') {
  const headers = { accept, 'user-agent': 'YoutubeCurator weekly digest' };
  if (token) headers.authorization = 'Bearer ' + token;
  const res = await fetch(url, { headers });
  if (res.status === 404) return null;
  if (res.status === 403 || res.status === 429) {
    const left = res.headers.get('x-ratelimit-remaining');
    throw new Error('GitHub refused the request' + (left !== null ? ' (' + left + ' calls left)' : '') + '.');
  }
  if (!res.ok) throw new Error('GitHub answered HTTP ' + res.status + ' for ' + url + '.');
  return accept.includes('raw') ? res.text() : res.json();
}

async function readRepo(name, since90) {
  const full = await gh(API + '/repos/' + name);
  if (!full) return { name, missing: true };
  const recent = await gh(API + '/repos/' + name + '/commits?since=' + since90 + '&per_page=100')
    .catch(() => null);
  const readme = await gh(API + '/repos/' + name + '/readme', 'application/vnd.github.raw')
    .catch(() => null);
  return {
    name: full.full_name || name,
    url: full.html_url,
    description: tidy(full.description || ''),
    language: full.language || '',
    stars: Number(full.stargazers_count) || 0,
    pushedAt: full.pushed_at ? new Date(full.pushed_at) : null,
    licence: full.license && full.license.spdx_id ? full.license.spdx_id : '',
    archived: full.archived === true,
    commits90: Array.isArray(recent) ? recent.length : null,
    readme: readme ? String(readme).slice(0, 6000) : ''
  };
}

const months = ms => Math.round(ms / (30 * DAY));
const stars = seen => Number(seen || 0).toLocaleString('en-GB');

function describeAge(date) {
  if (!date) return 'never';
  const days = Math.floor((Date.now() - date.getTime()) / DAY);
  if (days <= 0) return 'today';
  if (days === 1) return 'yesterday';
  if (days < 60) return days + ' days ago';
  return months(days * DAY) + ' months ago';
}

// The first sentence of a README that is prose, not a badge wall or a heading.
function frontPageSentence(readme) {
  const lines = String(readme || '').split('\n');
  for (const raw of lines) {
    const line = raw.replace(/<[^>]+>/g, ' ').replace(/!\[[^\]]*\]\([^)]*\)/g, ' ').trim();
    if (!line || line.startsWith('#') || line.startsWith('[![') || /^[|=+\-*]{2,}/.test(line)) continue;
    if (/^\[[^\]]+\]\([^)]+\)$/.test(line)) continue;
    const sentence = line.split(/(?<=[.!?])\s+/)[0];
    if (sentence.split(/\s+/).length < 4) continue;
    return sentence.length > 220 ? sentence.slice(0, 217) + '…' : sentence;
  }
  return '';
}

function health(f) {
  if (f.archived) return 'Archived, so it is read-only and nothing new will land.';
  if (!f.pushedAt) return 'No activity on record, so treat it as a starting point rather than a tool.';
  const days = Math.floor((Date.now() - f.pushedAt.getTime()) / DAY);
  if (days <= 90) return 'Looks active: work has landed in the last three months.';
  if (days <= 300) return 'Quiet but not abandoned: last activity was ' + describeAge(f.pushedAt) + '.';
  return 'Looks neglected: nothing has landed since ' + describeAge(f.pushedAt) + '.';
}

function redFlags(f) {
  const flags = [];
  if (f.archived) flags.push('archived');
  if (!f.licence) flags.push('no licence stated, so reusing it is legally unclear');
  if (!f.description && !f.readme) flags.push('no description and no front page to read');
  if (f.commits90 === 0) flags.push('no commits in the last three months');
  return flags;
}

function repoParagraph(f) {
  if (f.missing) {
    return '**' + f.name + '** — the link is dead: GitHub has no repo at that address this week, so ' +
      'either it was renamed, made private, or the video got the link wrong.';
  }
  const out = [];
  const what = f.description || frontPageSentence(f.readme);
  out.push('**[' + f.name + '](' + f.url + ')** — ' +
    (what ? what.replace(/\.$/, '') + '.' : 'no description on GitHub, so what it does has to be read from the code.'));
  const quoted = !f.description && what ? '' : (frontPageSentence(f.readme) || '');
  if (quoted && quoted.replace(/\W+/g, ' ').toLowerCase() !== what.replace(/\W+/g, ' ').toLowerCase()) {
    out.push('Its front page says: “' + quoted + '”');
  }
  out.push('Written in ' + (f.language || 'no single language') + ', with ' + stars(f.stars) + ' stars.');
  out.push('Last activity was ' + describeAge(f.pushedAt) + '.');
  out.push('Licence: ' + (f.licence || 'none stated') + '.');
  out.push(health(f));
  const flags = redFlags(f);
  if (flags.length) out.push('Red flags: ' + flags.join('; ') + '.');
  return out.join(' ');
}

// ---------- Sho's picks ----------

// Repos the videos did not mention, judged only on what a repo can prove about itself: it is alive,
// it carries a licence, and its own front page says a person can start without writing code.
const SEARCHES = [
  'topic:mcp-server',
  'topic:ai-agents',
  'topic:no-code',
  'topic:low-code'
];

const STAR_FLOOR = 300;
const ACTIVE_DAYS = 120;
// A repo with a stub README is not documented, however many stars it has.
const DOCS_FLOOR = 1200;

// What a front page has to say before a repo counts as reachable by someone who does not code.
// The capture is quoted in the digest, so the claim is the repo's own words, not a guess.
const EVIDENCE = [
  { test: /\b(npx\s+[@a-z0-9][\w@/.-]*)/i, buy: 'one command does the setup, so nothing is installed by hand' },
  { test: /\b(brew install\s+[\w@/.-]+)/i, buy: 'installs with one line on a Mac' },
  { test: /\bdocker run\s+([\w@/.:-]+)/i, buy: 'runs in one command if Docker is already there' },
  { test: /\b((?:uvx|pipx|pip install)\s+[\w@/.-]+)/i, buy: 'installs with one line for Python' },
  { test: /\b((?:one|single)[- ]command[^\n.]{0,40})/i, buy: 'promises a one-command start' },
  { test: /\b(MCP)\b/, buy: 'speaks MCP, the plug AI coding agents use to reach other tools' },
  { test: /\b(Claude Code|Cursor|Codex|Copilot|Windsurf)\b/i, buy: 'names an AI coding agent in its own docs' },
  { test: /\b(no[- ]code|without (?:writing )?code|no programming)\b/i, buy: 'aims itself at people who do not write code' }
];

async function candidates(since) {
  const seen = new Map();
  // Search takes a plain date; a full timestamp is refused as malformed.
  const sinceDate = String(since).slice(0, 10);
  const failures = [];
  for (const base of SEARCHES) {
    // No `license:` filter here: the search API refuses it, and the licence is checked on each
    // result anyway.
    const q = base + ' stars:>' + STAR_FLOOR + ' pushed:>' + sinceDate + ' archived:false';
    let found = null;
    try {
      found = await gh(API + '/search/repositories?sort=stars&order=desc&per_page=15&q=' + encodeURIComponent(q));
    } catch (error) {
      failures.push(error.message);
      continue;
    }
    for (const item of (found && found.items) || []) {
      if (!seen.has(item.full_name.toLowerCase())) seen.set(item.full_name.toLowerCase(), item);
    }
  }
  // An empty list and a search that never ran must not read the same in the digest.
  if (failures.length === SEARCHES.length) throw new Error(failures[0]);
  return Array.from(seen.values());
}

async function picks(mentionedNames, since) {
  const skip = new Set(mentionedNames.map(n => n.toLowerCase()));
  const eligible = [];
  for (const item of await candidates(since)) {
    if (skip.has(item.full_name.toLowerCase())) continue;
    if (item.archived || !item.license) continue;
    const pushed = item.pushed_at ? new Date(item.pushed_at) : null;
    if (!pushed || Date.now() - pushed.getTime() > ACTIVE_DAYS * DAY) continue;
    eligible.push(item);
  }
  eligible.sort((a, b) => b.stargazers_count - a.stargazers_count);

  const chosen = [];
  const unreadable = [];
  for (const item of eligible.slice(0, 12)) {
    if (chosen.length >= 5) break;
    let readme = '';
    try {
      readme = (await gh(API + '/repos/' + item.full_name + '/readme', 'application/vnd.github.raw')) || '';
    } catch (error) {
      readme = '';
      unreadable.push(error.message);
    }
    if (readme.trim().length < DOCS_FLOOR) continue;
    const page = (readme + '\n' + (item.description || '')).slice(0, 12000);
    const hits = [];
    for (const evidence of EVIDENCE) {
      const found = evidence.test.exec(page);
      if (!found) continue;
      const quote = found[1] ? found[1].replace(/\s+/g, ' ').replace(/[:·|]+$/, '').trim().slice(0, 60) : '';
      hits.push({ buy: evidence.buy, quote: quote.length > 4 ? quote : '' });
      if (hits.length === 2) break;
    }
    if (!hits.length) continue;
    chosen.push({ item, hits });
  }
  // A week where nothing was readable is not the same as a week where nothing was good enough.
  if (!chosen.length && unreadable.length) throw new Error(unreadable[0]);
  return chosen;
}

function licenceLine(spdx) {
  if (!spdx) return 'Licence: none stated, so reuse is legally unclear.';
  // GitHub says NOASSERTION when the terms are the repo's own: source-available, not open source.
  if (spdx === 'NOASSERTION') return 'Licence: custom or source-available terms, so read them before reusing it.';
  return 'Licence: ' + spdx + '.';
}

function pickParagraph(pick) {
  const item = pick.item;
  const out = [];
  out.push('**[' + item.full_name + '](' + item.html_url + ')** — ' +
    (item.description ? item.description.replace(/\.$/, '') + '.' : 'a repo worth reading on its own page.'));
  out.push('Written in ' + (item.language || 'no single language') + ', with ' + stars(item.stargazers_count) + ' stars.');
  out.push('Last activity was ' + describeAge(item.pushed_at ? new Date(item.pushed_at) : null) + '.');
  out.push(licenceLine(item.license && item.license.spdx_id));
  const why = pick.hits.map(h => h.quote ? h.buy + ' (`' + h.quote + '`)' : h.buy);
  out.push('Why this one: ' + why.join('; ') + '.');
  return out.join(' ');
}

// ---------- the file ----------

const ukDate = date => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(date);
const longDate = date => new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', day: 'numeric', month: 'long', year: 'numeric' }).format(date);

// A description is mostly a sponsor read. What is left once those sentences go is the only part
// worth quoting as what the video is about.
function describe(text) {
  const sponsor = /sponsor|thanks to|promo code|affiliate|offer code|% off|discount|merch\b|sweepstakes|sign up|free trial|start building|book a demo/i;
  const link = /(https?:\/\/|www\.)/i;
  const kept = String(text || '')
    // Everything from CHAPTERS on is a running order, not a description.
    .split(/\bCHAPTERS\b/i)[0]
    .split(/(?<=[.!?])\s+/)
    .map(line => line.trim())
    // A sentence carrying a link is the sponsor read, not what the video is about.
    .filter(line => line && !sponsor.test(line) && !link.test(line))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  return kept;
}

function snippet(text, width = 200) {
  if (!text) return '';
  if (text.length <= width) return text;
  const cut = text.slice(0, width);
  return cut.slice(0, cut.lastIndexOf(' ')) + '…';
}

function render({ roster, since, now, videos, failures, repos, repoLines, picks: chosen, picksNote }) {
  const lines = [];
  lines.push('# Vibecoder picks — ' + ukDate(now));
  lines.push('');
  lines.push(videos.length + ' new ' + (videos.length === 1 ? 'video' : 'videos') + ' from ' +
    roster.channels.length + ' tracked ' + (roster.channels.length === 1 ? 'channel' : 'channels') +
    ', ' + longDate(since) + ' to ' + longDate(now) + '.');
  lines.push('');
  if (failures.length) {
    lines.push('A channel did not answer, so its week may be short: ' +
      failures.map(f => f.channel + ' (' + f.why + ')').join('; ') + '.');
    lines.push('');
  }

  if (videos.length) {
    lines.push('**This week on YouTube**');
    lines.push('');
    const shown = videos.slice(0, VIDEO_CAP);
    for (const video of shown) {
      const when = video.published ? longDate(video.published) : 'undated';
      const about = snippet(describe(video.description));
      lines.push('- [' + video.title + '](https://www.youtube.com/watch?v=' + video.id + ') — ' +
        video.channel + ', ' + when + '. ' + (about || 'No description beyond a sponsor link.'));
    }
    if (videos.length > shown.length) {
      lines.push('');
      lines.push('The newest ' + shown.length + ' are above; ' + (videos.length - shown.length) +
        ' more came out this week and are on YouTube, left out so this stays readable.');
    }
    lines.push('');
  }

  lines.push('## Repos the videos recommended');
  lines.push('');
  if (!repos.length) {
    lines.push('None this week. No video from the roster carried a GitHub link, so there is nothing to read here rather than something missing.');
  } else {
    for (const line of repoLines) {
      lines.push(line);
      lines.push('');
    }
  }
  lines.push('');

  lines.push("## Sho's picks");
  lines.push('');
  if (!chosen.length) {
    // A search that never ran is not a week with nothing worth having, and must not read like one.
    lines.push(picksNote
      ? 'The picks could not be gathered this week: ' + picksNote.replace(/^The picks half could not finish: /, '')
      : 'Nothing cleared the bar this week: no repo outside the videos was both maintained, licensed, and set up for someone who does not write code. Padding this list would be worse than an empty week.');
  } else {
    for (const pick of chosen) {
      lines.push(pickParagraph(pick));
      lines.push('');
    }
    if (chosen.length < 3) {
      lines.push('Only ' + chosen.length + ' cleared the bar this week. The rest of what GitHub surfaced was either stale, unlicensed, or needed a terminal to be useful.');
      lines.push('');
    }
    if (picksNote) {
      lines.push(picksNote);
      lines.push('');
    }
  }
  lines.push('---');
  lines.push('');
  lines.push('Written on ' + longDate(now) + ' from ' + roster.file + ' and GitHub.');
  return lines.join('\n') + '\n';
}

// ---------- run ----------

async function main() {
  const now = new Date();
  const since = new Date(now.getTime() - WEEK);
  const roster = readRoster();
  if (!roster.channels.length) {
    throw new Error('The channel list at ' + roster.file + ' has no channels in it, so there is nothing to follow this week.');
  }

  const { videos, failures } = await weekVideos(roster.channels, since);
  const repos = mentioned(videos);

  const repoLines = [];
  const repoNoteParts = [];
  let repoRead = 0;
  for (const repo of repos) {
    try {
      const f = await readRepo(repo.name, new Date(now.getTime() - 90 * DAY).toISOString());
      repoLines.push(repoParagraph(f));
      repoRead += 1;
    } catch (error) {
      // GitHub's limit can land mid-list. Stop here and say how far it got rather than losing the
      // URLs the videos named.
      repoNoteParts.push('Only ' + repoRead + ' of ' + repos.length + ' repos could be read: ' + error.message);
      break;
    }
  }
  if (repoNoteParts.length) {
    repoLines.push('_Some repos could not be read this week: ' + repoNoteParts.join(' ') + '_');
  }

  let chosen = [];
  let picksNote = '';
  try {
    chosen = await picks(repos.map(r => r.name), new Date(now.getTime() - ACTIVE_DAYS * DAY).toISOString());
  } catch (error) {
    picksNote = 'The picks half could not finish: ' + error.message;
  }

  const markdown = render({
    roster, since, now, videos, failures, repos, repoLines, picks: chosen,
    picksNote
  });

  const dir = path.join(root, 'digests');
  const file = path.join(dir, ukDate(now) + '.md');
  if (fs.existsSync(file) && !force) {
    process.stdout.write('A digest for ' + ukDate(now) + ' already exists; leaving it alone. Use --force to replace it.\n');
    return;
  }
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, markdown);
  process.stdout.write('Wrote ' + path.relative(root, file) + ': ' + videos.length + ' videos, ' +
    repos.length + ' repos from videos, ' + chosen.length + ' picks.\n');
  if (failures.length) {
    process.stdout.write('Channels that did not answer: ' + failures.map(f => f.channel).join(', ') + '\n');
  }
}

// Only run when asked for directly, so the file can be read without writing a digest.
const executed = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (executed) {
  main().catch(error => {
    process.stderr.write('The digest did not run: ' + error.message + '\n');
    process.exitCode = 1;
  });
}
