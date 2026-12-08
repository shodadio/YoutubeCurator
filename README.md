# YoutubeCurator

**YoutubeCurator** is a personal YouTube subscriptions reader: your channels, newest first, with no
account, no API keys, no algorithm and nothing running in the background. It is a small Node
server plus a static front end, and the whole library is one JSON file on your machine.

The app lives in [`app/`](app/).

## Run it

```sh
cd app
npm start            # or: node server/index.js
```

Then open <http://localhost:4173>. Node 20 or newer; there is nothing to install — the project
has no runtime dependencies.

The library is written to `app/data/youtubecurator.json`. Delete that file, or use Settings →
Danger, to start again.

## The four screens

- **New** — only the newest video from each channel, so a quiet subscription list stays quiet.
- **All** — everything known, in chronological order, one row per video: a small picture, the
  channel, the title and how old it is. Tapping a row plays it in that row's place, and a bar
  above the tabs brings you back to whatever is playing. Search filters titles and channels; one
  *All channels* button opens a searchable list of the roster.
- **Saved** — the videos you kept, newest first, with the same search box as All. Every card
  and the player carry a Save button; saving does not move a video, and marking one watched does
  not remove it from here.
- **Settings** — reached from the top bar rather than the tabs, because it is a place you
  configure, not a list you watch. Roster import, which player to use, SponsorBlock, auto-roll
  (play the next video when one ends, and keeps going through All when the current screen runs
  out of rows until you stop it or nothing is left unwatched), export/restore, and the danger
  zone.

Videos are checked when you open the app (if *Refresh when I open the app* is on) or when you
ask it to check. There is no polling and no scheduled job.

## Where the videos come from

Each channel on the roster is read once per check from YouTube's own Atom feed
(`youtube.com/feeds/videos.xml?channel_id=…`). That feed needs no key and no login, and returns
the channel's newest fifteen videos; the app stores what it has seen and keeps watched marks
across checks.

## Your roster

Settings → Checking → Import takes `subscriptions.csv` from Google Takeout
(YouTube and YouTube Music → subscriptions → `subscriptions.csv`) or an OPML export. Importing
replaces the roster and keeps the videos already stored.

## The three players

- **YouTube** — the private embed. It plays ads.
- **Piped** — a public instance resolves the stream, so there is no ad-bearing player. Public
  instances are frequently refused by YouTube; YoutubeCurator tries a list of them and reports what each
  one said, remembering dead hosts for the session.
- **Local** — `yt-dlp` resolves the stream on this machine and the browser plays it directly.
  Put `yt-dlp` on your PATH; without it the app says so instead of failing silently.

SponsorBlock segments are looked up by video id and skipped in the player, including on the
YouTube source, and the skip is shown in the player rather than happening invisibly.

A video reopens where you stopped it. The playhead is kept with the library, written when you
pause, finish or close the player, and the player offers *Start over* when it resumes.

## Your data

Settings → Your data exports one JSON file (`{ app, version, exportedAt, data }`) and restores
it. A restore replaces what is here rather than merging, and a damaged, unknown or newer-format
file is refused with the reason. Settings → Danger resets to an empty library or erases
everything.

Before the first change of each day, the library is copied to `app/data/youtubecurator-backups/`
as it was found, seven days deep. So a mistaken reset costs a day, not a library: Settings → Your
data says when the newest copy was taken and puts it back in one press, after a confirmation.

## Tests

```sh
cd app
npm test
```

The suite covers the roster parser, the Atom reader, the store and its merging rules, the daily
copies, backup validation, and the HTTP routes including the refusal paths (wrong content type,
malformed bodies and paths, oversized rosters and streams, concurrent checks).

The same suite runs in GitHub Actions (`.github/workflows/tests.yml`) on every pull request and
on every push to `main`. Making that check required before a merge needs GitHub Pro: on the Free
plan, branch protection and rulesets are only available for public repositories.

## Project layout

```
app/
  server/        HTTP routes, Atom fetching, store, roster parsing, backup, yt-dlp
  public/        the four screens, styles, and the player
  test/          node:test suites
  sample/        a two-channel subscriptions.csv to try the import
  data/          your library (created on first run, not in git)
prototype/       the original single-file prototype
```

## Limitations

- One check reads the newest fifteen entries per channel; older videos are not backfilled.
- Piped playback depends on public instances that YouTube may refuse at any time. The failure is
  reported per instance instead of being retried forever.
- Local playback needs `yt-dlp` installed and able to reach YouTube from your machine.
- It is single-user by design: there are no accounts and no authentication, so run it on your own
  machine rather than exposing it to the network.
