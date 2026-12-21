# VRadio 📻

[简体中文](README.md) | **English**

> A zero-dependency local internet radio player — focused on Chinese stations, with overseas stations as a bonus. No VPN required: run `npm start` and listen. A native Android app (Kotlin + Compose + Media3) is included too.

Listen to 1,600+ stations in your browser: the full CNR / CRI lineup, provincial and city stations across China, music and arts frequencies, **plus over 100 mainstream Western music stations verified for direct playback from mainland China** (Radio Paradise / Classic FM / Heart / Skyrock / SomaFM…) and international news stations such as CNN / NPR / BBC. The core Web app is about 8,000 lines (13 frontend modules plus index.html, the Node server, and the sync engine), with no npm dependencies, no build step, no data collection, and fully local operation. The Android and Web versions share the same data and compatible formats (see [android/README.md](android/README.md)). The Web interface is currently Chinese-only; English UI labels in this README are translations for readability.

## Features

- 🎧 **Ready to play out of the box**: 1,600+ stations are built in and grouped into 9 content categories (**华语音乐 / 欧美音乐** (Chinese Music / Western Music) / 亚洲·港台 (Asia · HK & Taiwan) / 国际新闻·谈话 (International News · Talk) / 新闻资讯 (News & Current Affairs) / 交通广播 (Traffic Radio) / 文艺·生活 (Arts · Lifestyle) / 财经 (Finance) / 综合·其他 (General · Other)). Domestic sources come from community-maintained public stream lists.
- 🎵 **Music first**: Chinese Music (华语音乐) and Western Music (欧美音乐) are pinned to the top. Every Western station has been tested over direct connections from mainland China and plays without a proxy; Western news/talk stations (CNN / NPR / BBC…) get their own category instead of being mixed in with music.
- 🔍 **Search**: filter by station name instantly; multiple space-separated terms must all match ("音乐 北京" → Beijing Music Radio; try "中国之声", "Love", or "Capital").
- ⭐ **Favorites**: click the leading ☆ to favorite, or double-click a station row to play and favorite it (long-press on mobile). Favorites persist in localStorage and are keyed by source URL, so they reattach automatically after a station is renamed; export an m3u backup for another device, then import it to restore your favorites.
- 🕘 **Recently played**: the Recent category keeps the last 20 stations in playback order and combines with "Last listened" for continue-listening.
- 🧭 **Discover page**: the header "发现" (Discover) button derives six groups from local fields — Featured stations / Reliably direct (from accumulated quality stats when the latest observation is still valid) / Recently added / Recently restored / Has now-playing info / Not yet heard — for a little inspiration on what to listen to next (all computed locally, no network calls).
- 📊 **Local listening stats**: daily listening time is recorded only on this machine (sampled from the playback state machine) and can migrate across machines with a full backup; nothing is uploaded.
- 🗂️ **Grid/list views**: "▦ 网格" (Grid) shows large cards, five columns per screen (two on phones); "☰ 列表" (List) uses two-line details, centered with a width limit. The choice is remembered automatically.
- 🖥️ **New desktop shell** (November 2026 UI redesign): at ≥1024 px the layout switches automatically to a sidebar plus a top continue-listening card (spinning record animation, picks up where you left off); narrow windows keep the compact classic layout unchanged. Set `localStorage['feat.uiRefresh']='0'` to opt out.
- 🖼️ **Station logos**: cards/rows show station artwork so stations are easy to recognize — Western logos come from Radio Browser mirror data (matched deterministically by stream URL during sync), while domestic Qingting stations resolve logos on demand for favorites and the currently playing station, then cache them permanently. **Stations without a logo get a first-letter tile** with a background color generated deterministically from the station name, keeping rows with and without images visually consistent; images load directly, and broken images automatically turn into first-letter tiles.
- 🔐 **Lock screen / media keys**: MediaSession API — lock screen, Bluetooth headphones, and keyboard media keys can play/pause and show the station name.
- 😴 **Sleep timer**: choose 15/30/60 minutes from the menu; volume fades out and stops at the end. Click again while active to cancel.
- ⌨️ **Keyboard and mobile friendly**: `↑`/`↓`/`Home`/`End` list navigation, `↓` from the search box jumps to results, and a single Tab stop (roving tabindex); on phones, less-frequent actions collapse into the "⋯ 更多" (More) menu so the header doesn't crowd out content; the Maintenance dialog traps focus, closes on Esc, and returns focus.
- 🎨 **Light and dark themes**: follow the system by default; the top-right **🌓 button** manually cycles System → Light → Dark, and the choice is remembered.
- 🔄 **Automatic multi-source failover**: stations often have several stream URLs; when one fails, the next is tried automatically, including automatic conversion between Qingting m3u8 and direct MP3.
- 🎛️ **Manual source selection**: for a multi-source station that's playing, click the bottom bar to open the source picker and switch to a specific source or "↺ 恢复默认" (Restore default) in one click (the ⚙ source manager can preselect sources, enable/disable them, reorder them, and add labels).
- 🩺 **Station detail center**: click ⓘ on a row/card to open a panel with structured diagnostics for every source of the station (result code / latency / response bytes / playback mode) + source enable/disable, play, and copy URL + this station's song history + one-click restore defaults.
- ⚙ **Category and station maintenance**: the top-right "⚙ 维护" (Maintenance) panel lets you tune the list — move stations to any category (including a new one), rename, or hide them; create, rename (existing name = merge), or hide categories. Hidden items disappear completely and don't get in the way. Per-station inline source management (add fallback sources / enable-disable sources / manual ordering / source labels, draft editing per object, and a three-way choice for concurrent conflicts); personal settings are local, **rebind by source URL identity, and survive sync rebuilds**, can be exported/imported as JSON, and reset in one click. If upstream sync causes source-URL drift, the panel shows a list of unmatched adjustments.
- 🛡️ **Local m3u8 proxy**: a built-in same-origin stream proxy + hls.js segment rewriting bypasses CORS restrictions on Chinese station CDNs (CNR's CDN locks CORS to specific origins, so direct playback always fails — this project solves that with the proxy).
- 🔄 **One-click source sync**: the "同步源" (Sync Sources) button pulls the latest domestic sources from upstream, reclassifies stations by name, and individually tests and rebuilds the Western Music and International News stations (about 1 minute; see [Source updates and maintenance](#source-updates-and-maintenance)).
- 🩺 **Dead-link checks**: the "体检" (Check) button probes each station in the current list server-side (no CORS limits) and marks it ✓/✗. **✗ stations are hidden by default and persisted locally (two tiers: Suspected and Defunct — promoted to Defunct after ≥3 consecutive failed rechecks and at least 30 days since first failure; a successful recheck revokes the mark and restores the station)**. They stay hidden after refresh; use the "✗ 无效源" (Invalid sources) toggle when needed (the choice is remembered). Checks also recheck hidden dead stations, so revived stations return automatically.
- 🖥️ **Zero dependencies**: Node built-in modules + one local copy of hls.js; no `npm install` and no build step.
- 🧪 **L0–L5 layered test system**: `npm test` is the zero-dependency entry point (contract comparison / unit tests / server matrix / browser PR gate / nightly drills); see [Development and testing](#development-and-testing).

## Quick start

```bash
git clone https://github.com/vjoy233/vradio.git
cd vradio
npm start          # or node server.js
```

Open **http://localhost:8137** in a browser and click any station to play.

For Android (native Kotlin + Compose + Media3, including APK packaging and in-app hot updates of the station data), see [android/README.md](android/README.md).

<details>
<summary>Requirements / changing the port or listen address</summary>

- Node.js ≥ 14 (only built-in modules `http`/`https`/`fs`/`path`)
- Change the port: `PORT=9000 npm start` (Windows PowerShell: `$env:PORT=9000; npm start`)
- Listens only on `127.0.0.1` by default (for security); to let other devices on your LAN connect: `HOST=0.0.0.0 npm start`, at your own risk (`/proxy` and `/api/check` are restricted to public http(s) destinations).
</details>

<details>
<summary>Don't want to run a server? Double-clicking index.html works too (with limited functionality)</summary>

In file:// mode you can browse and play the full library (the data comes from the sync-generated `radio-data.js`, a snapshot from the last `npm run sync`). The m3u8 proxy path is unavailable, so stations that only have m3u8 (such as CNR) cannot play (you get a failure message instead of a crash), and backend features such as sync, checks, and adding stations are unavailable. `npm start` is recommended.
</details>

## Usage

- **Search**: the top input filters by name (multiple space-separated terms must all match, e.g. "音乐 北京"); **Categories**: switch with the top chips (music listeners can go straight to the pinned "Chinese Music" / "Western Music").
- **View switching**: top-right "▦ 网格 / ☰ 列表" (Grid / List) — Grid is the default (single-column long lists waste too much vertical space); the choice is saved in localStorage and remembered.
- **Station logos**: stations with artwork show it on cards/in rows. Three sources, in order: built-in curated hard-coded logos → `logos.txt` (generated by sync, Western stations) → runtime resolution (**only for favorites + the currently playing station**: Qingting channel page cover, otherwise a Radio Browser favicon; successful results are cached permanently; failed lookups are retried after 7 days). Images load directly via `<img>`, not through the proxy; broken images fall back to a first-letter tile automatically.
- **Invalid-source stations**: stations marked ✗ by Check are hidden from the list by default (exception: the currently playing station); use the "✗ 无效源" (Invalid sources) toggle above the list to show/hide them at any time, remembered in localStorage. Dead marks are persisted locally (**Suspected: 180 days / Defunct: permanent**, rebound by source URL identity so upstream renames and recategorizations still match), and the stations stay hidden by default after refresh. Running Check again also rechecks hidden dead stations, **automatically restores revived stations to the list**, and clears their marks.
- **Theme**: the top-right **🌓** button cycles System → Light → Dark and remembers the choice; System follows system appearance changes live.
- **Favorites**: ☆ ⇄ ★ at the start of a row; double-click a row = play and favorite (mobile: long-press the row); "导出收藏" (Export favorites) creates m3u files other players can read; importing restores favorite state automatically.
- **Playback controls**: bottom bar play/pause, equalizer animation, 🔇/🔊 mute (unmuting restores the current station's remembered volume), live volume percentage while dragging, current station and connection status; the 😴 button opens the sleep timer menu (click again while active to cancel).
- **Manual source selection**: for the playing multi-source station, click the bottom bar to open the source picker — click a row to switch immediately ("默认" (Default), "正在用" (In use), and "追加" (Added) badges distinguish sources); "↺ 恢复默认源" (Restore default source) clears the remembered working source and replays by heuristic. The ⚙ source manager can also preselect a source with the inline ▶ while not playing.
- **Per-station volume memory**: station levels differ a lot, so volume is remembered per station — turn station A down, switch away, and come back to find its level restored. Stations never adjusted use the global default (the global anchor is updated along with the first adjustment). Mute is transient and not stored.
- **Back to now playing**: after scrolling far or switching categories, click the current station name in the bottom bar to jump back to its row with a brief highlight.
- **Lock screen / media keys**: ⏯ play/pause, ⏮/⏭ previous/next favorite; the lock-screen/Bluetooth notification shows the station name + large artwork when available.
- **Multi-tab double-play protection**: when two tabs are open, the one that starts playing wins and the other pauses automatically (the station position is kept and can resume).
- **Song history**: when the current station changes songs, history is recorded automatically (12 songs per station); click the song title in the footer to see that station's recent songs. "导出全部" (Export all) in the panel downloads a txt list (`歌名（台名 · 时间）` — song name, station · time) to search in a music app.
- **Station detail center**: open from a row/card ⓘ, the footer ⓘ, or ⚙ source manager "详情" (Details) — station info + structured per-source diagnostics (✓/✗ result code, latency, response bytes, playback mode, same criteria as Check) + source enable/disable, play, and copy URL + song history + one-click restore defaults.
- **Discover page**: header "发现" (Discover) opens a separate panel with six groups: "Featured stations / Reliably direct / Recently added / Recently restored / Has now-playing info / Not yet heard" (derived from local fields and quality stats; click to play; quality data builds up automatically with playback and checks).
- **Keyboard help**: press `?` anywhere to see all shortcuts.
- **Sync sources**: top-right "同步源" (Sync Sources), completed in about 1 minute (including testing each Western station; if upstream fails, the old list is kept and never cleared); when done, the status bar shows a **diff summary** (N added, M removed) and specifically names any removed stations that were favorites.
- **Check**: switch to a category or filter by search and click "体检" (Check) to probe each station (a station is live if any source is live); it can be cancelled at any time and marks ✓/✗ — a station marked with a struck-through ✗ is almost certainly offline.
- **Personal supplementary list**: create `my-radio.txt` in the project root (same format as radio.txt, gitignored); the page merges it automatically and sync never overwrites it.
- **Category and station maintenance**: the top-right "⚙ 维护" (Maintenance) button opens the panel — **Categories tab**: rename (renaming to an existing category merges them; a merge is hard to split), hide, delete a self-created category (its stations return to their sync default category), or create a category; **Stations tab**: search and locate a station, move it to any category (including one created while moving), rename it (display only — favorites and logos follow the source URL), hide it (fully hidden everywhere, including "全部" (All) and search; restore it from the panel), **inline source management** (⋯ expands: add fallback sources — manual rescue for stream URL drift; check liveness first and reject fake/dead streams, accept only if it passes, append at the tail without touching original sources; plus source enable/disable, move up/down for manual ordering, and source label notes); ↺ on a station reverts all personal adjustments in one click. Personal adjustments live only in browser localStorage and **rebind by source URL identity — they keep working after sync rebuilds and upstream renames/recategorizations**. "导出配置" (Export configuration) saves JSON for backup/another device (import is a full overwrite), and "重置" (Reset) returns to sync defaults in one click; when sync rebuilds Western stations with changed source URLs, the panel lists unmatched personal adjustments at the top so you can reassign or clear them.
- **Import your own list**: top-right "导入列表" (Import list) lets you choose a txt/m3u file and loads it immediately.
- **Full backup**: the ⚙ panel's "备份全部" (Back up everything) packs favorites / maintenance config / health marks / song history / personal stations into `vradio-backup.json` (v3 format, with optional quality and listening-stats sidecars); before restoring you see an overwrite preview, and failures honestly distinguish uncommitted from rolled back and show the recovery path.
- Waiting 5–10 seconds after clicking play is normal (live streams are slow to set up, not frozen).

## Development and testing

Zero dependencies is a core design rule: only Node built-in modules + a local copy of hls.js, and tests install nothing either. `npm test` is the L0–L5 layered test entry point (plan: [docs/testing-strategy-2026-11.md](docs/testing-strategy-2026-11.md)):

```bash
npm test               # Entry point: three-way contract key comparison → pure-function/fixture files → smoke last (offline, seconds)
npm run test:contract  # L0 targeted: contracts/ three-way key whitelist + generated assets/manifest consistency
npm run test:unit      # L1 targeted: pure functions/state machines/fake browser (player/store/sync/logos/ui-* etc., 30+ files in vm sandboxes, no long-running server)
npm run test:api       # L2 targeted: real-server matrix (smoke/quality/listen-stats/myradio/station/np-proxy/sync-api)
npm run test:browser   # Chromium PR gate on the real page (needs the standalone Playwright directory .ci/browser; CI installs it automatically)
npm run test:nightly   # Nightly layer: fault-injection drills + long soak (--real adds real-source sampling, --soak=N sets duration, --quick runs drills only)
```

There is no lint/typecheck configuration; for changes, run `npm test` as a smoke regression first, and verify behavior by starting the server and actually clicking play in a browser. Contracts shared by the Web and Android apps (the radio.txt row format, the `radio.*` persistent-key whitelist, the backup v3 schema) live in `contracts/`; changing a contract requires updating the contract tests on both sides.

## Source updates and maintenance

Station sources are the heart of this project, and stream URLs naturally drift or go offline. VRadio addresses this with dual upstreams and four-layer awareness:

**Dual upstreams**

| Source | Content | How it syncs |
|---|---|---|
| [gaotianliuyun/gao](https://github.com/gaotianliuyun/gao) | 1,400+ Chinese stations (CNR / regional / music / China Broadcast) | One-click sync fetches the upstream radio.txt directly |
| [AlonDrilich/radio-playlists](https://github.com/AlonDrilich/radio-playlists) (Radio Browser data mirror) | Global top-500 most-voted stations | One-click sync filters to Western countries → **tests each station individually** (4.5 s timeout, must keep producing data) → keeps only live streams |

Sync fetches from the GitHub mirror (via api.github.com, with a gh CLI fallback) and does not rely on Radio Browser's official API. Its API mirror is now directly reachable, but name-based matching across our 1,600+ stations is unreliable, so it is not used for overview enrichment (see the test notes below).

**Four layers of dead-link awareness**

1. **During sync**: the Western Music / International News · Talk categories are rebuilt from scratch after individual live tests, so offline stations disappear automatically; domestic stations are reclassified by station-name keywords (upstream category headers are ignored, making us immune to upstream reorganizations).
2. **During checks**: the "体检" (Check) button probes each station in the current list server-side (server-side checks bypass CORS) and shows visual ✓/✗ marks.
3. **During playback**: automatic multi-source switching — if a station fails to play, its other URLs are tried automatically (Qingting m3u8 ⇄ direct MP3 ⇄ proxy).
4. **Manual user rescue**: the ⚙ Maintenance panel lets you **add fallback sources** to dead stations (accepted only after a live check); added sources rebind by URL like favorites and memory, and remain effective after sync rebuilds.

**Command-line use** (sync without opening the page):

```bash
npm run sync                 # = node update-sources.js, syncs station sources (logos updated in the same run)
npm run sync -- --logos      # rebuild logos.txt only (seconds; no live checks and radio.txt is untouched)
```

Before syncing, the old list is backed up automatically as `radio.txt.bak`; `my-radio.txt` is personal and never overwritten.

## How it works

### 1. An internet radio station = an endless audio stream URL

Listening to radio is essentially handing an HTTP address that keeps producing audio to `<audio>`. The most basic radio needs just one line:

```html
<audio src="http://lhttp.qingting.fm/live/273/64k.mp3" controls></audio>
```

### 2. In practice there are three walls; VRadio's three-stage playback strategy handles each one

| Level | Mechanism | Notes |
|---|---|---|
| ① Direct MP3/AAC first | Native cross-origin `<audio>` playback | Media elements **do not need** CORS permission. Qingting's `lhttp.qingting.fm/live/{id}/64k.mp3` is the best option for domestic stations; when a `ls.qingting.fm/live/{id}.m3u8` URL is encountered, it is automatically converted to the MP3 direct stream with the same id |
| ② Direct m3u8 | hls.js (MSE) | Works only when the CDN allows cross-origin requests (some overseas stations do) |
| ③ Local proxy fallback | `server.js`'s `/proxy?url=` | Same-origin relay of playlists and segments (hls.js `xhrSetup` resolves relative segments against the remote base); any CORS restriction stops mattering — CNR's ngcdn CDN has been tested and requires this path |

Each station tries ①→②→③ in order and reports an error only when all three fail.

### 3. Where the station data comes from

`radio.txt` comes from the open-source project [gaotianliuyun/gao](https://github.com/gaotianliuyun/gao), maintained continuously by the community. Its format is minimal:

```text
Category name,#genre#
Station name,http://stream-url
Station name,http://fallback-url
```

Multiple rows with the same name = multiple fallback sources for one station (the basis of automatic failover). Update the list:

```bash
gh api repos/gaotianliuyun/gao/contents/radio.txt --jq .content | base64 -d > radio.txt
```

## Tested results and known gotchas (October 2026, direct connections from mainland China)

- ✅ Tested playable in a browser: Love Radio FM103.7 (direct MP3), CNR Voice of China (中国之声, proxy + hls.js), Dynamic 101 / Classic 947 / East Radio News / Traffic Radio 105.7 (direct MP3), YES 933 / Class 95 Singapore (direct AAC), **Capital FM London (direct MP3, starts instantly)**
- ✅ Western-station availability: all 223 Western stations in Radio Browser's global top 500 were tested; 177 work over direct connections (80%)
- ❌ **Program guides (EPG) were removed (2026-10-12)**: most program data available from Qingting's SSR was outdated, and Western/overseas stations had no data source at all; the practical value didn't justify the maintenance cost, so the feature was removed entirely (implementation and test details are in git history and PR #4). On boot, old `radio.epg` caches left in localStorage by earlier versions are cleaned up.
- ✅ **Logo sources verified (October 2026)**: Qingting channel pages `m.qtfm.cn/channels/{id}` embed a cover image (`<img class="img" src="…!200">`, a 200 px thumbnail that loads directly) — deterministically obtainable from the stream URL; the old `pic.qingting.fm/2013/channel_logo/{id}.jpg` pattern now returns 404 for channel ids (it only works for radio directory ids); Western stations use `tvg-logo` from the Radio Browser mirror's m3u (currently 104/195 ≈ 53% coverage, matched by stream URL); the favicon from Radio Browser's `byurl` API is the runtime fallback (mirror de1 is directly reachable).
- ⚠️ The official Radio Browser API mirror (`de1.api.radio-browser.info`) has been tested as directly reachable since October 2026 (contrary to the old "unreachable from mainland China" note), but matching its data by name across our 1,600+ stations is unreliable (only Western stations have mirror metadata), so **overview enrichment was not adopted** — the list overview uses "check status + source count".
- ⚠️ **`live.xmcdn.com` (Ximalaya CDN) is a fake stream**: it returns `206 / audio/aac` with only 336 bytes; don't trust status codes when checking liveness — require sustained data output.
- ⚠️ Qingting MP3 streams are slow to start; 5–10 seconds after clicking is normal.
- ⚠️ Stream URLs drift: if a station won't play, switch sources or click "同步源" (Sync Sources) to rebuild first, before suspecting the code.

## Directory structure

```text
vradio/
├── index.html        # Shell: DOM + styles (light/dark themes, two views/logo toggle, ⚙ maintenance panel, #detail overlay, safe-area)
├── store.js          # Storage convergence layer: the only read/write point for radio.* persistent keys (/api/store primary + localStorage mirror, multi-tab broadcast reconciliation, empty-overwrite guard)
├── player.js         # Playback engine: three-stage strategy/source decision chain/stream self-healing + working-source memory/MediaSession/sleep timer/per-station volume/multi-tab double-play protection
├── logos.js          # Sole owner of logo data: three-level resolution/permanent cache/favorites + now-playing priority completion/broken-image fallback
├── app.js            # App layer: list/search/categories/favorites/two-view rendering/⚙ maintenance panel/station detail center/discover page/now-playing polling + song history/keyboard shortcuts (central state + single render entry)
├── sync.js           # Sync/health-check orchestration (manual full + boot silent + post-sync incremental + first-run baseline, four channels; diff summary + missing-favorite callouts): only calls interfaces exposed by App/Player
├── features.js       # Release flags (metadataV2/listenStats/discovery/uiRefresh; C3 discoverySidecar is hard-defaulted to false; localStorage['feat.*'] temporary overrides)
├── srcorder.js       # Source order/disabled-state pure functions (single source of truth with identical Web/Android semantics; shared by applyCfg and the playback decision chain)
├── quality-store.js  # Source-quality sidecar client: /api/quality event merging/idempotency, file:// local fallback, 30-day stability assessment (not in the main radio.* store or backups)
├── metadata.js       # Now-playing event pipeline: ICY title normalization/splitting, generation checks, current-track updates, song history/MediaSession/UI
├── listen-stats.js   # Local listening stats: PLAYING time only, local-day buckets with midnight splitting, idempotent /api/listenstats increments, 90-day trim
├── playlist-import.js # Playlist import parser: unified PLS/XSPF/ASX/m3u/plain-URL parsing, fully local with zero network requests and size/depth caps
├── backup.js         # Backup v3 pure-logic core: version detection, key whitelist, sidecar migration/trimming, import commit + rollback on failure
├── freshness.js      # Freshness preference and clock state machine: fresh/due/unknown from asset refresh time, prompt cooldown and dismissal
├── server.js         # Static server + /proxy stream proxy + /api/* (sync/check (incl. detail=1 structured checks)/mystation/nowplaying/store/quality/myradio/listenstats, with SSRF/CSRF/key-whitelist guardrails)
├── update-sources.js # Source sync engine: dual-upstream fetch + individual Western-station live tests + structured checkDetail + logo extraction + diff summary + network security guardrails (can run as a standalone CLI)
├── contracts/        # Single source for cross-platform contracts: radio-keys.json key whitelist + diagnostic/quality/metadata/backup v3/curated sidecar schemas + golden fixtures (named by tests on both Web and Android)
├── discovery-sidecar.js # C3 curated sidecar read-only loader (not loaded by default; hard-off, whole-file validation, corrupt-data fallback)
├── discovery-publish.js # C3 independent snapshot publisher (writes only to the caller's directory; normalized write + read-back check before rename)
├── tools/            # C3 two-round re-measurement: measure-recommended-radio.js measuring tool / c3-rounds-to-evidence.js round aggregation / c3-evidence.js arithmetic check (fixed NO_GO, nothing is published)
├── test/             # Zero-dependency L0–L5 test system: run.js entry + harness/ (fake clock/fake browser/HTTP fixture) + 30+ test files + nightly/ (drills/real-sources/soak)
├── ui-demo/          # Browser E2E scripts: pr-smoke.cjs PR gate / multi-tab.cjs multi-tab adversarial tests / browser-matrix.cjs ten-viewport matrix (.ci/browser/ is the standalone Playwright tool directory)
├── android/          # Native Android app (Kotlin + Compose + Media3, monorepo subdirectory): see android/README.md
├── docs/             # Plans/reviews/audits/test strategy/acceptance records (plan-*.md, review.md, testing-strategy-*.md, adr/, etc.)
├── radio.txt         # Station database (1,600+ stations, 9 content categories; generated by sync, do not edit by hand)
├── radio-data.js     # Classic-script wrapper for radio.txt (window.RADIO_DATA, generated by sync): lets a file:// double-click load the full library directly
├── logos.txt         # Logo data (Western Music/International News · Talk categories, generated automatically by sync; rebuild separately with node update-sources.js --logos)
├── hls.min.js        # Vendored hls.js v1.5.20 (Apache-2.0)
├── my-radio.txt      # Personal supplementary list (gitignored; merged automatically by the page and never overwritten by sync)
├── data/             # Primary store for the frontend persistence layer, store.json (written by /api/store; generated at runtime, gitignored)
├── package.json      # npm scripts such as start / sync / test (see Development and testing above)
└── LICENSE           # MIT
```

## Roadmap

- [x] Stream-interruption self-healing + working-variant memory (recovers/switches sources automatically when playback drops; remembers the last working source for each station)
- [x] Add custom stations (in the ⚙ panel; written to my-radio.txt only after passing a live check; never overwritten by sync)
- [x] Now-playing metadata + recent song history (Western Icecast stations show the current song and sync it to the lock screen; domestic m3u8 stations show nothing due to protocol limits)
- [x] Keyboard shortcuts (`/` search, Space play/pause, `←`/`→` switch favorites, `↑`/`↓`/`Home`/`End` list navigation, `↓` from the search box enters results, `?` shortcut help)
- [x] Silent checks at startup (favorites + recently played stations are probed automatically; dead stations hide without a manual check)
- [x] Full lock-screen/media-key support (⏮/⏭ switch favorites + large artwork, r2 batch)
- [x] Per-station volume memory / Back to now playing / song-history export / multi-tab double-play protection / sync diff summary (including missing-favorite callouts) / full library under file:// (r2 batch)
- [x] Maintenance-panel fallback source appending (user-level manual rescue for stream URL drift: live check first, append only without changing identity, rebinding after sync rebuild; r2 batch)
- [x] r4 expansion: `contracts/` single source for cross-platform contracts + source lifecycle (enable/disable, manual order, labels) + **station detail center** (per-source structured diagnostics + consolidated source management) + footer source picker overlay (November 2026)
- [x] Desktop UI redesign: ≥1024 px sidebar shell + continue-listening card + per-object drafts / three-way conflict choice in Maintenance (November 2026, [docs/ui-redesign-plan-2026-11.md](docs/ui-redesign-plan-2026-11.md))
- [x] Local listening stats + Discover page + full backup v3 (including quality/stats sidecar cross-device migration, B3/B4)
- [x] Automated test system L0–L5: contracts/unit/server matrix/browser PR gate/nightly drills ([docs/testing-strategy-2026-11.md](docs/testing-strategy-2026-11.md))
- [ ] Native Android app (**still evolving**: native Kotlin + Compose + Media3, monorepo `android/` subdirectory; an APK can already be built and the in-app "Check for data updates" pulls the latest station library from the repository — see [android/README.md](android/README.md) and [docs/plan-android.md](docs/plan-android.md); mobile devices can't reach a localhost network, so we're not taking a responsive Web/PWA route — owner decision)
- [ ] More Western stations (the C3 curated playlist third upstream is still No-Go: hard-disabled in code, contracts and publisher isolated; waiting for a real upstream, two rounds of direct-connection tests in China, and human listening evidence; see [docs/c3-recommended-radio-gate-2026-11.md](docs/c3-recommended-radio-gate-2026-11.md))
- [ ] Listening-stats overview UI (stats are already stored daily and migrate with backups; there is no dedicated overview UI yet)
- [ ] Catch-up / program replay (technical spike first; for personal local use only)

> Withdrawn: alarm clock (the sleep timer already fades out; alarm semantics don't fit the local Web form, so it's on hold); genre subcategories (already covered by the 9 content categories).

## Acknowledgements and license

- Station data: [gaotianliuyun/gao](https://github.com/gaotianliuyun/gao) and its upstream live-stream community
- [hls.js](https://github.com/video-dev/hls.js) v1.5.20 (Apache-2.0), vendored locally for offline use
- This project's code is released under the [MIT](LICENSE) license

## Disclaimer

This project does not store, upload, or redistribute any audio content. It only aggregates publicly available internet radio stream URLs and proxies playback locally for personal study and research. Copyright in station content belongs to its respective owners; stream URLs are provided by third parties and may stop working at any time. Do not use this project for public distribution or commercial purposes.
