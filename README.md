# Track Limits plugin

The Track Limits plugin runs next to an Assetto Corsa dedicated server and records every lap for
[tracklimits.live](https://tracklimits.live). This repository has the **downloads** (see
[Releases](../../releases)) and the **full source code** of the plugin (in [`source/`](source)), so you can
read exactly what runs on your PC and build it yourself.

License: [MIT](LICENSE).

## What it does on your PC

- **Listens for your AC server** on UDP port 12000, on this PC only (`127.0.0.1`). acServer sends it lap,
  session and chat events through its normal plugin interface (`UDP_PLUGIN_ADDRESS` in `server_cfg.ini`).
- **Passes everything on** to sTracker / KissMyRank if you use them, so they keep working.
- **Saves laps to a file first** (`data/laps.jsonl`), then uploads them. Nothing is lost if your internet drops.
- **Reads** your AC server folder, the game's `content` folder (to fingerprint car and track files, so laps
  on different mod versions aren't compared) and Steam's library list (only to find the server during setup).
- **Changes `server_cfg.ini` only when you say yes** during setup. It shows every line first and saves a backup.
- Installs itself to `%LOCALAPPDATA%\TrackLimits` (no admin rights), and adds a Start menu entry and a
  `tracklimits://` link that only starts it. It starts with Windows only if you say yes.

## What it sends, and where

Everything goes over HTTPS to tracklimits.live, signed with your server's own key:

| When | What |
|---|---|
| Each lap | Server name, track and layout, session, car and skin, driver name and Steam ID, lap time, cuts, grip, and fingerprints (SHA-256) of the car and track files |
| Every minute | Plugin version, this PC's name, what the server runs (track, cars), whether acServer is running, health counters (laps, errors), whether website control is on |
| A driver joins or types `!pb`, `!top`… | That driver's Steam ID, name, car and track, to get their private reply |
| Website control on | The names of tracks and cars installed in your game, so you can pick from them |
| Setup | The server's name, while you connect it to your account |

It also asks GitHub for the newest release of this repository, to update itself.

## What the website can make it do

**By default: nothing.** The plugin records and uploads laps, and that's it.

**Website control** lets the server's owner start, stop and restart acServer and switch its track and cars
from the website. It's **off unless you turn it on on the server PC**: say yes in setup, open Track Limits
from the Start menu and type `control`, or run `TrackLimits.exe --website-control on`. The website can't turn
it on. Even when it's on, the plugin only accepts those commands, only for the acServer it was set up with.
Before switching track and cars it checks everything is installed and backs up `server_cfg.ini` and
`entry_list.ini`, and it only switches when nobody is on the server.

**Updates**: the plugin installs new releases from this repository by itself while nobody is driving (or
right away when the owner clicks *Update now*), always after checking the download's SHA-256 against the release. To turn that off, set `"autoUpdate": false`
in `config.json`; then the website's *Update now* button doesn't work either.

**In-game messages**: the site can reply to drivers privately in chat (a welcome, `!pb` and so on). The plugin
only ever sends short plain-text lines (200 characters at most, a handful at a time), only to that driver.

## Build it yourself

You need [Node.js](https://nodejs.org) 22.18 or newer.

```
cd source
npm install
npm test
npm run build:exe        # Windows: plugin/dist/TrackLimits.exe
```

Or run it straight from source: `cd source/plugin` then `node src/main.ts --setup`.

What's not here: the tracklimits.live website and the service that receives laps from rented servers. They
run on Track Limits' own machines, never on yours.

Questions or a security concern? Discord: https://discord.gg/8SUATN4en5
