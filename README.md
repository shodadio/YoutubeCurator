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

It answers on this machine only (`127.0.0.1`), and refuses a request that arrives under any other
name, so a page on another site cannot borrow the address and read your library. To serve it
elsewhere on purpose, set `HOST` (for example `HOST=192.168.1.20`) and list the names it may
answer to in `ALLOWED_HOSTS`, comma-separated and without the port; a lone `*` names every host,
for when it sits behind a proxy whose name the build cannot know — the Dockerfile does exactly
that.

On a phone the page carries an install manifest, so it can be added to the home screen and opens
without browser chrome. An installed icon opens without the server too: the page and its files are
kept in the browser's cache, and the page says plainly when the server is not answering. The
library itself still comes from the server, so it is never a copy from another day.

The library is written to `app/data/youtubecurator.json`, beside the app rather than beside the
folder you started it from: change folder, and you still open the same library. `YOUTUBECURATOR_DATA`
names another folder, for a machine that keeps its data apart from the code. A library left in the
folder you started the command from is moved beside the app on the first start. Delete the file, or
use Settings → Danger, to start again. The roster, your saved videos and your watched marks are kept in
the browser as well, so a deleted file comes back with them; Reset forgets that copy too.

In Docker the folder is inside the container, and a container that is replaced takes it with it.
Give it a volume and the library outlives the container:

```sh
docker compose up --build        # the compose file mounts a named volume at /app/data

docker run -v youtubecurator-data:/app/data -p 8080:8080 youtubecurator
```

A host that gives every start a new machine and no disk cannot keep any file; there, the browser
copy is the only thing that comes back, and Settings → Your data → Export is the other net.

## The four screens

- **New** — only the newest video from each channel, so a quiet subscription list stays quiet.
  Anything you started and did not finish waits at the top of this screen, so picking it up again
  does not mean scrolling All. *Mark all watched* is the one press that can empty a screen, so it
  offers **Undo** while its note is up.
- **All** — everything known, in chronological order, one panel per video: the picture across
  the width, the title under it, and one line below with the channel, the age, a bookmark and a
  *More* menu. One 16:9 player sits at the top of the screen; tapping a panel opens that video
  there, and the player stays while the list scrolls under it. A bar above the tabs brings you
  back to whatever is playing. Search filters titles and channels; two switches narrow it to
  *Unwatched only* or put *Oldest first*; one *All channels* button opens a searchable list of the
  roster. The list arrives a screenful at a time, so a library of a few thousand videos is not
  drawn in one go. In a window at least 900px wide the list is two cards across, and a day
  heading spans both.
- **Saved** — the videos you kept, newest first, with the same search box as All. Every panel and
  the bar above the tabs carry a bookmark; saving does not move a video, and marking one watched
  does not remove it from here.
- **Settings** — reached from the top bar rather than the tabs, because it is a place you
  configure, not a list you watch. The button in the top bar reads Done there, and pressing it
  puts you back where you were. A row of jumps at the top opens any section; the roster has a
  filter that finds a channel by name, handle or id. Roster import, which player to use,
  SponsorBlock, auto-roll (play the next video when one ends, and keeps going through All when
  the current screen runs out of rows until you stop it or nothing is left unwatched),
  export/restore, and the danger zone.

Videos are checked when you open the app (if *Refresh when I open the app* is on), when you
tap the wheel on New or All, or when its countdown runs out. The wheel checks every 15 minutes
while New or All is on screen; nothing runs in the background. A check reads a channel's feed
again only when it has posted since the previous check. New videos take you to the top of the list.

A channel that fails is asked once more before it is reported, and Settings → Checking lists the
failures with one button to try those channels again. A channel whose feed comes back full, with
its oldest entry newer than anything already stored, posted more than fifteen videos since the
last check: Settings names it rather than letting the library look complete.

## Where the videos come from

Each channel on the roster is read once per check from YouTube's own Atom feed
(`youtube.com/feeds/videos.xml?channel_id=…`). That feed needs no key and no login, and returns
the channel's newest fifteen videos; the app stores what it has seen and keeps watched marks
across checks.

Each video also keeps the opening of its own description, as a brief peek under its title. A
video already stored gains it on the next check while it is still among the channel's newest
fifteen; anything older than that never gets one.

## Your roster

Settings → Roster → Import takes `subscriptions.csv` from Google Takeout
(YouTube and YouTube Music → subscriptions → `subscriptions.csv`) or an OPML export. Importing
replaces the roster; the videos of a channel it no longer lists go with it.

One channel can be added by its own address instead: paste a `youtube.com/channel/UC…` link, or
one that names the `@handle`, and the button beside it adds it. On an empty library the New screen
asks for that one channel first, and checks it at once, so the first screen is not empty. Settings
→ Roster carries the same field. A handle does not carry the channel id, so it is looked up once
from YouTube's own page; the next check gives the channel its name.

Snoozing a channel keeps it out of every check for a week and keeps it on the roster. Removing
one takes it off the roster and takes its videos with it, saved or not, so nothing from a removed
feed shows again.

A panel's *More* menu and the playing bar's *More* menu carry Remove from your roster: one
press takes that channel and its videos off the roster for good, and the note that follows opens the channel's
own page on youtube.com in a new window. That page is where the subscription itself is ended.
YoutubeCurator never touches your YouTube account, so a channel removed here is still subscribed
there, and YouTube will not say it was changed.

Under a playing video are Mark watched, with the video's Save bookmark and *More* menu on the
right. Open on YouTube is in the *More* menu, and opens a new window: closing it brings you back
to the app where you left off. The bar above the tabs carries Save, the *More* menu and Close, so
both marks stay reachable once the playing card has scrolled away.

## The three players

One player belongs to the whole session: its box stays at the top of the page and the video
changes inside it, so opening another card or the auto-roll's next video reuses the same iframe
and keeps the browser's permission to play with sound. The YouTube player is built on the first
YouTube video opened and reused after that; Piped and local reuse one plain video element.

- **YouTube** — the private embed. It plays ads.
- **Piped** — a public instance resolves the stream, so there is no ad-bearing player. Public
  instances are frequently refused by YouTube; YoutubeCurator tries a list of them and reports what each
  one said, remembering dead hosts for the session.
- **Local** — `yt-dlp` resolves the stream on this machine and the browser plays it directly.
  Put `yt-dlp` on your PATH; without it the app says so instead of failing silently. Settings caps
  the height it asks for at 1080p by default, so a phone is not handed a file larger than its
  screen; *Best* asks for whatever there is.

SponsorBlock segments are looked up by video id and skipped in the player, including on the
YouTube source, and the skip is shown in the player rather than happening invisibly.

While a video plays the screen stays awake, so the phone does not sleep under a long video. A
browser that cannot hold the screen open plays as before.

A video reopens where you stopped it. The playhead is written when you pause, finish or close the
player, into `app/data/positions.json` beside the library rather than inside it — a bookmark is
written far more often than anything else changes, and it should not rewrite every video you have
stored. An exported copy still carries the playheads. The player offers *Start over* when it
resumes.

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
malformed bodies and paths, requests under another hostname, writes from another site, oversized
rosters and streams, concurrent checks).

The browser files are checked too: every script must parse, the player and the roll must load with
no page to draw into, and the install manifest must name pictures that exist.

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

- One check reads the newest fifteen entries per channel; older videos are not backfilled. If a
  channel posted more than that between two checks, the videos in between cannot be fetched, and
  Settings says which channels that happened to.
- Piped playback depends on public instances that YouTube may refuse at any time. The failure is
  reported per instance instead of being retried forever.
- Local playback needs `yt-dlp` installed and able to reach YouTube from your machine.
- It is single-user by design: there are no accounts and no authentication, so run it on your own
  machine rather than exposing it to the network.
