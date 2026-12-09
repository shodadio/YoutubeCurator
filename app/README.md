# YoutubeCurator

A personal YouTube subscriptions reader. It shows what your channels have posted, in order,
with no recommendations, no accounts and no API keys.

## Run it

```sh
node server/index.js          # or: npm start
```

Then open <http://localhost:4173>. Node 20 or newer; there are no dependencies to install.

The library lives in `data/youtubecurator.json` next to the app, not in the folder you started the
command from; a library found there is moved into place on the first start. Delete it — or use Settings → Danger — to start again. The roster, your saved videos and your watched marks are also kept in
the browser, so a deleted or rebuilt library comes back with them; Reset forgets that copy too. A library left under the old `quiet.json` name is
moved into place on the first run. If the move is refused, it is read where it is and Settings
says why.

## Where the videos come from

Each channel on your roster is read once per check, from YouTube's own Atom feed
(`youtube.com/feeds/videos.xml?channel_id=…`). It returns the channel's newest fifteen videos.
Nothing is polled in the background: a check happens when you open the app, if you have left
"Refresh when I open the app" on.

## Your roster

Settings → Checking → Import takes `subscriptions.csv` from Google Takeout
(YouTube and YouTube Music → subscriptions → subscriptions.csv), or an OPML export. Importing
replaces the roster; videos already stored are kept.

## The three players

- **YouTube** — the private embed, which plays ads.
- **Piped** — a public instance resolves the stream, so no ad-bearing player. Public instances
  are frequently refused by YouTube; YoutubeCurator tries a list of them and tells you what each said.
- **Local** — `yt-dlp` resolves the stream on this machine and the browser plays it directly.
  Put `yt-dlp` on your PATH; without it the app says so instead of failing silently. Settings caps
  the height it asks for at 1080p unless you ask for the best there is.

SponsorBlock segments are looked up by video id and skipped in the player, including on the
YouTube source.

A playhead is written when you pause, finish or close the player, into `data/positions.json` beside
the library rather than inside it: a bookmark costs one small write, not a rewrite of every video
stored. An exported copy still carries the playheads.

## Backup

Settings → Your data exports a single JSON file and restores it. A restore replaces what is
here rather than merging; a damaged or unknown file is refused.

Before the first change of each day, a copy of the library is kept in
`data/youtubecurator-backups/`, the last seven days. Settings → Your data puts the newest one
back. A folder left under the old `quiet-backups` name is moved into place on the first run; if the
move is refused, its copies are still offered and Settings says why.

## Tests

```sh
npm test
```
