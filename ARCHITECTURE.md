# Reddify — architecture

Reddify is a self-hosted music app with Spotify's catalogue and a Spotify-like UI (red instead of green). Spotify
provides everything you browse (home, search, albums, artists, playlists, recommendations, the account's library),
read through a real Spotify web player running in a server-side Chromium. The **audio** comes from either Spotify itself
— a separate Google Chrome with Widevine plays the track in the real web player and the engine records a virtual
speaker's output — or from YouTube Music, matched and downloaded once into a shared library. Every later play, for every
user, comes from that file — even when both Spotify and YouTube are down. The admin chooses the connection: Spotify only,
YouTube only, or either with the other as fallback.

## 1. Components

```
  browser / Android ──HTTPS──► reverse proxy (TLS, authentik forward auth)
                                  │ http
                                  ▼
                               caddy ──► app (Node 24, Fastify)          ──► YouTube Music / googlevideo (yt-dlp)
                                          │  SQLite + /data/library        ──► i.scdn.co (covers)
                                          │  CDP + VNC (bearer per user)   ──► authentik (OIDC, JWKS)
                                          │  HTTP + bearer (capture)
                                          ▼
                                       chromium (Go manager + one Chromium/Xvfb/x11vnc per instance) ──► open.spotify.com
                                          │
                                       capture (Google Chrome + Widevine under Xvfb, PulseAudio null sink,
                                                parec → ffmpeg/FLAC, VNC) ──► open.spotify.com (playback only)
```

| Container | What | Network |
|---|---|---|
| `caddy` | TLS (internal CA / LE) or plain HTTP behind NPM (`Caddyfile.http`); only published ports | public, edge |
| `app` | API + web UI + library + downloader; runs as uid 10001, read-only rootfs, no capabilities | edge, backend, egress |
| `chromium` | `chromium/manager` (Go, from tiktok_logger/insta_logger): starts one sandboxed Google Chrome per instance under its own uid, relays CDP and VNC only with that instance's HMAC token. Chrome, not Debian's Chromium, because Spotify's page checks for Widevine as it loads and without a CDM renders a degraded player that says "Playback of protected content is not enabled"; this browser still never plays anything | backend, egress |
| `capture` | `capture/` (Node + Google Chrome): one Chrome with Widevine plays Spotify's web player into a PulseAudio null sink; the engine records that sink to FLAC and streams it to the app. Token = `HMAC(CONTROL_SECRET, 'rdf/capture/token')`. One engine for the whole server (audio is serial) | backend, egress |
| Android client | github.com/revocx35/reddify_android (Kotlin, Compose, Media3, Cast) | — |

## 2. Data flow

**Catalogue** (`server/src/spotify/`). `SpotifySession` attaches over CDP to the instance's open.spotify.com tab and
listens to `Network.requestWillBeSent` for the web player's own GraphQL calls (`api-partner.spotify.com/pathfinder`).
From them it learns (a) the current request headers (bearer, client-token, app version — refreshed by the player
itself) and (b) each operation's **persisted-query hash** and variable template (`ops` table). A query is replayed
**inside the page** with `fetch()` (Spotify's origin, cookies and TLS), variables merged over the template. Unknown
or stale (`PersistedQueryNotFound`) operations are learned by navigating the tab to a page that runs them
(`LEARN_URLS`). 401/403 → reload the tab for fresh headers; 429 → error to the user. `parse.ts` turns the answers into
`shared/api.d.ts` models (defensive; pinned by `src/__fixtures__`, captured 2026-11-06). Spotify's public Web API
(`api.spotify.com/v1`) is **not** used: it answers 429 to web-player tokens.

Operations used: `home`, `searchDesktop`, `searchTracks`, `getAlbum`, `queryArtistOverview`, `fetchPlaylist`,
`getTrack`, `internalLinkRecommenderTrack` (autoplay, Smart Shuffle), `libraryV3` + `fetchLibraryTracks` (logged in only).

**Audio** (`server/src/library/`). The admin's `audio_source` setting decides the order the two connections are tried
(`sources.ts`): `youtube`, `spotify` (no fallback — the admin's choice is honoured), `youtube-preferred` or
`spotify-preferred` (the other one is tried when the first cannot deliver). A track is only ever stored once, in one
file, whichever connection produced it.

*YouTube Music*: first play of a track → `POST /api/tracks/:id/prepare` (or the stream request itself) → `Downloader.ensure`:
`py/ytm.py` (ytmusicapi) searches "artist title" on YouTube Music (songs, then videos), `matcher.ts` scores candidates
(title core words ≥ 50 %, artist, duration within 15 s, penalties for live/remix/karaoke…) → `yt-dlp` (deno solves
YouTube's JS challenge) writes the m4a straight into `library/tmp/<id>.m4a` with `--no-part`; it prints `ext size` before
the download, so `GET /api/stream/:id` already serves Range requests from the growing file (`GrowingFileReader`).

*Spotify* (the capture container): the engine opens `open.spotify.com/track/<id>` in its own Chrome (the only browser in
the stack with Google's Widevine CDM), presses play with a trusted CDP click, and checks what the player actually started
against the track's own duration — an advert (Spotify Free inserts them between tracks) or a queue that moved on is waited
out, never recorded. Only then does it pause, rewind to the start, start `parec` on the monitor of a PulseAudio null sink
("the virtual speaker") and press play again; the sink is encoded to FLAC with ffmpeg. A duration that does not match
mid-capture still aborts the file, so the wrong audio cannot reach the library. The recorder starts the encoder at the first frame
above an audibility threshold (25 ms pre-roll) and stops at the track's own length, so the file starts where the music
starts; when it is finished ffmpeg has written the final STREAMINFO block, which is what makes the duration and the
seeking correct. Because the recording is real time, the app streams it **chunked while it is being written**
(`sendJob` with `job.live`, no Content-Length, no ranges): the first play starts a few seconds in and fills up as the
song plays. `files.source` records which connection produced each file.

Done → the file moves to `library/<xx>/<id>.<ext>`, cover saved, `files` row `ready`, FTS index updated. Every later
play — any user, any Spotify instance — is a plain file. Failures are remembered for 10 min. Measured on a busy 3-core host:
match 1.6 s, first byte ~9 s, done ~10 s for YouTube; 3-5 s to the first byte and the song's length for a Spotify
capture. The player prefetches the next queued track 15 s into the current one, so queues play gap-free (a Spotify-sourced
next track needs its own song-length of lead time).

**Offline / Spotify down.** Every Spotify-backed route catches "unavailable" (502/503) and falls back: search →
FTS over the library, home → recently played / liked / library, recommendations → random library tracks, stream →
file (metadata is in `tracks`). The Android app additionally keeps downloaded songs on the phone.

**Multi-user and instances.** Users: local (argon2id) or authentik (OIDC, auto-created; first user or
`OIDC_ADMIN_GROUP` = admin; display name = authentik username, re-synced at each sign-in). Each user has their own Chromium instance (= their own Spotify login, personal home and
recommendations) unless the admin sets **shared mode** (`settings.instance_mode = shared`, one instance for all).
Idle browsers stop after `BROWSER_IDLE_MINUTES`. The library **files** are shared by design (one file per Spotify track
id, streamed for everyone), but **the listing is per user**: `library_tracks` (migration 5) records which songs each user
fetched — queueing/playing a track writes the user's own entry (`Repo.claimLibrary`), and every listing a non-admin sees
— `GET /api/library/downloads`, the `downloaded` count, the offline library search/home, recommendations and Smart
Shuffle fallbacks, and the `cached` flag on any track — reads only those entries, so nobody can browse the library to see
what the other users listen to. Admins see the whole shared library. The audio engine is shared too: one Spotify account
records for everyone, set up once by an admin (Settings → Admin → Spotify audio).
Spotify login: the instance owner (or an admin) opens Spotify's login page in a second tab and types it on the live
screen (noVNC over `/api/vnc`), or pastes an `sp_dc` cookie. The tab closes itself once the `sp_dc` cookie exists.

**Own playlists** (`api/playlists.ts`). Users create, rename, describe, reorder (drag on the web, move up/down on
Android), add to and delete their own playlists; a Spotify playlist can be copied into one ("Save as my playlist",
up to 1000 songs). They are stored in Reddify's DB, private to the owner (every route answers 404 for anyone else's
id), work offline like Liked Songs (tracks keep their metadata in `tracks`), and never touch the Spotify account:
writing Spotify playlists would need calls the web player's learned queries do not cover. A track appears once per
playlist; positions are dense (0…n-1). Limits: 1000 playlists per user, 10 000 songs per playlist.

**Editing Your Library** (`api/catalog.ts`, web `player/library.ts`, Android `LibraryScreen`). An Edit button (sidebar
pencil and the library page on the web, pencil in the Android library header) shows a ✕ on removable items. Own
playlists are deleted (after a confirm; they only exist in Reddify). Spotify playlists, albums and artists are only
**hidden in Reddify**: `PUT /api/library/hidden/:kind/:id` stores the card in `library_hidden` (per user) and
`/api/library` filters it out; nothing is sent to Spotify, the account keeps the item. The card is taken from the
account's own library read (never from the client), so only items really in the library can be hidden. Removed items
are listed under "Removed" in edit mode (also when Spotify is down) and `DELETE /api/library/hidden/:kind/:id`
restores them. The built-in entries (Liked Songs, Library, Recently played, Spotify Liked Songs) are not removable.

**Smart Shuffle** (`Catalog.smartShuffle`, `POST /api/smart-shuffle`, web `player.ts`, Android `PlayerConnection`).
The shuffle button cycles off → shuffle → Smart Shuffle → off, as in Spotify. With Smart Shuffle on, the client sends the
ids of the playing list (≤ 500); the server asks Spotify's per-track recommender (`internalLinkRecommenderTrack`, the
same query autoplay uses, cached 10 min) for up to 5 random tracks of that list, mixes the answers round-robin and drops
every track of the list and duplicates. The web player inserts one recommendation after every 3 upcoming songs (and
tops up when none is ahead any more); Android adds them to the Media3 playlist, whose shuffle order puts each new item at
a random place. Recommended songs carry a sparkle (queue, player bar, now playing) and are taken out of the queue again
when Smart Shuffle is turned off (except the one playing). Spotify down → random library songs (`offline: true`).
Why not Spotify's own Smart Shuffle: the web player's `smartShuffle` query only answers `{available, uri}`, and `uri` is
empty until a Spotify client has *played* the list with Smart Shuffle on; the catalogue browser never plays, so its
recommendations are not reachable through learned queries. Nothing is written to the Spotify account.

**Wrapped** (`GET /api/wrapped?year&tz`, `library/wrapped.ts`, web `pages/Wrapped.tsx`, Android `WrappedScreen`).
A yearly recap like Spotify's, built from the user's own listening in Reddify: every song that played 30 s
(`POST /api/tracks/:id/played`, both clients) is a row in `listens` (full history, migration 6, backfilled from `plays`;
the same song reported twice within 30 s counts once). It reports minutes (from the songs' lengths), plays, distinct
songs/artists (main artist), top 100 songs, top 10 artists, top 5 albums, minutes per month, plays per local hour, the
biggest day, the longest daily streak, the first song of the year and a "listening personality" (loyalist ≥ 30 % one
artist, replayer ≥ 10 % one song, night owl / early bird ≥ 30 % of plays at those hours, explorer ≥ 80 % distinct, else
all-rounder; needs 20 plays). `tz` (minutes east of UTC) makes year bounds, days and hours local. Artist photos: the top
5 artists' `queryArtistOverview` (cached) within a 4 s budget, else the cover of their most-played song. Only the
signed-in user's own listens are read. The clients show a page (stats, personality, top artists/songs/albums, charts,
"Play top songs", "Save as playlist" = `POST /api/playlists` with the top ids) and full-screen story slides; a Home
banner appears in December (and to 15 January for the previous year). Spotify's own Wrapped is not used: it only
covers what the Spotify account played, and Reddify never plays there.

**Casting.** Web: Google Cast sender SDK (Chrome only, loaded from gstatic). Android: Cast framework, "mirroring"
(local ExoPlayer runs muted, track changes / play / pause / seek are repeated on the Chromecast). Both use
`POST /api/tracks/:id/cast` → `https://<origin>/cast/<trackId>.<exp>.<uid>.<hmac>`: a 12-hour capability for one
track, the only unauthenticated media route (a Chromecast has no session). The proxy exempts `/cast/` from authentik.

## 3. Security model / threat model

Assets: user accounts and sessions, Spotify logins in the Chromium profiles, the admin's settings. Attackers: the
internet (the site is public), a malicious web page (CSRF), a curious household user, a compromised Spotify page.

- **Outer gate:** reverse proxy + authentik forward auth for everything except `/cast/` (HMAC) — the app is not reachable
  without an authentik session or an authentik bearer token.
- **Login:** OIDC (code + PKCE + state + nonce, ID token verified via JWKS, iss/aud/exp) or local accounts: argon2id
  (19 MiB, t=2), constant-time miss, per-IP + per-account throttling (429 + lockout), optional TOTP (replay-protected),
  first admin only with the one-time `SETUP_TOKEN`, admin-created users get a temporary password they must change.
- **Sessions:** 256-bit random tokens, only SHA-256 stored, `__Host-reddify` cookie (Secure, HttpOnly, SameSite=Lax),
  idle 14 d + absolute 90 d, new session on every login, logout deletes the row, password change ends other sessions,
  disabling a user ends all. Android: same token as `Authorization`/`X-App-Authorization: Bearer rdf_…`, or the
  authentik access token (JWT of the `reddify-android` provider, verified via JWKS).
- **CSRF / cross-site:** unsafe methods with a cookie need the per-session `x-csrf-token`; any request with a
  cross-site `Sec-Fetch-Site` or a foreign `Origin` is refused (also logins); WebSockets need a same Origin.
- **Headers:** strict CSP (no inline script; gstatic only for the Cast SDK; images only from Spotify's CDN), HSTS,
  `X-Frame-Options: DENY`, nosniff, `Referrer-Policy: no-referrer`, `no-store` on the API. Errors are generic.
- **Input:** zod on every body/query/param; Spotify ids `^[A-Za-z0-9]{22}$`; YouTube ids `^[A-Za-z0-9_-]{11}$`;
  child processes get argv arrays (no shell); everything from Spotify's page is parsed defensively and capped; image
  URLs only from `*.scdn.co` / `*.spotifycdn.com`; CDP expressions embed only `JSON.stringify` literals.
- **Abuse:** per-IP request budget, body limit 64 KiB, max 3 parallel downloads, file size cap 200 MB.
- **Isolation:** the Chromium policy allows only Spotify + its login providers' hosts (Google's sign-in also needs its country domains, listed one by one); each instance runs under its
  own uid with the Chromium sandbox on; the manager accepts only the instance's HMAC token (derived from
  `CONTROL_SECRET`, which the browsers never see). Containers: read-only rootfs, `cap_drop: ALL`,
  `no-new-privileges`, app as non-root.
- **Not protected against:** an admin (sees all users, can stop browsers); a Reddify user who can manage the shared
  instance sees that Spotify account's screen. The shared files are streamed by track id for anyone signed in (one copy,
  many listeners), but library **listings** are per user: a non-admin only sees the songs they fetched themselves
  (`library_tracks`), so the library cannot be browsed to learn what others listen to.
- **The audio engine** (`capture`) holds one Spotify account for the whole server, set up by an admin only (login over
  VNC, or an `sp_dc` cookie pasted in the admin panel — the cookie is never logged and never leaves the container).
  Its Chrome runs as an unprivileged uid inside a read-only, capability-stripped container with the same seccomp profile
  as the catalogue browser; the engine's HTTP API, its growing-audio route and its VNC tunnel are reachable only on the
  internal `backend` network and only with the derived bearer token. The engine's Chrome plays through a PulseAudio null
  sink inside that container, so no other process on the host can listen to it, and nothing on the host can inject audio
  into a recording.
- **Logs:** request logging is off (cast URLs carry a capability); tokens, headers and hashes are never logged.

## 4. Key decisions

- **No DRM circumvention.** Spotify streams are Widevine-encrypted. The engine never touches the CDM, the keys or the
  decrypted buffers: a stock Google Chrome (the only build with Widevine) plays the track through Spotify's own player,
  and the engine records what the browser has already handed to the operating system's audio stack — a virtual speaker
  inside its own container. That is the same thing a sound card driver would see, and it is why the audio is FLAC (the
  decoded PCM, losslessly) and not the original AAC stream.
- **Two connections, one choice.** YouTube Music (matching + yt-dlp, like spotDL) is fast, unpolluted and needs no
  account; Spotify's own player is exact (no wrong match possible), but real time — one song takes one song — and needs an
  account of its own, of any tier: the web player serves Spotify Free at AAC 128 kbit/s and Premium at 256 (adverts are
  waited out, not recorded). The admin decides, including the fallback order, and the setting is stored in `settings`
  (`audio_source`) so it survives restarts.
- **Replay the web player, don't reimplement it.** Hashes/headers are learned from the page; nothing is signed or
  minted by Reddify. Spotify's Web API is rate-limited for these tokens, pathfinder isn't.
- **One file per Spotify track id**, shared by all users and instances ("prefer the local copy").
- **AAC/m4a** (YouTube itag 140, `--fixup never`) plays in Chrome, Firefox, Safari, ExoPlayer and Chromecast; the
  bytes on disk equal the bytes streamed during the first play.

## 5. Platform constraints

- YouTube requires PO tokens for most player clients; only yt-dlp's default client works without one (2026-11).
  When downloads start failing, bump `YTDLP_VERSION` in the Dockerfile and rebuild.
- yt-dlp's JS challenge (deno) dominates first-play latency (~4 s); node is slower.
- Playwright's Chromium has no AAC decoder (screenshot runs show "cannot play"); Debian Chromium / Chrome do.
- **Widevine only exists in Google Chrome**, not in Debian's Chromium or Playwright's — both browsers here are Chrome's
  own .deb: the catalogue one so Spotify's page renders normally (it still never plays), the engine one because that is
  where audio is captured. The engine is a separate container for a different reason: it needs a PulseAudio sink, one
  shared Spotify account and serial, real-time recording. Widevine also refuses to initialise in headless mode, hence
  Xvfb in both.
- With Chrome, the managed policy lives at `/etc/opt/chrome/policies/managed/` (`/etc/chromium/` is ignored and the
  catalogue browser would then have no URL allowlist at all). Prove it after any change to that image: a navigation to a
  host outside the allowlist must land on `chrome-error://chromewebdata/`.
- A capture is real time and needs the engine's account to be free: Spotify plays one stream per account, so recording
  from the same account someone is listening on stops their playback. Use a dedicated account (any tier).
- Spotify Free works in the web player (AAC 128 kbit/s; Premium gets 256) and inserts adverts between tracks: the
  preflight waits an advert out before it starts recording, so an advert is never stored and the track is still captured.
  A duration that changes mid-capture aborts the file instead.
- Starting a track: the engine clicks the track page's own play button (never the sidebar's or the now-playing bar's)
  and accepts the track only when that button reads "Pause" and the player's duration is the track's.
- The end of a recording: the recorder stops at the track's exact length counted from the first audible frame, holding
  the last 1.5 s back so it can end at the silence before an autoplayed next song instead of including its first moment.
- The selftest proves Chrome → PulseAudio → FLAC with a test tone only; opening a track page, the preflight and the
  rewind are covered by `capture/src/chrome.test.ts` (stubbed browser) and by a real capture on the deployment.
- **Ad blocking in this browser is a network rule, not an extension.** Chrome-branded builds stopped loading extensions
  from the command line in 137 and no longer run uBlock Origin's manifest-v2 build at all, so `BLOCK_ADS=1` maps
  Spotify's advert and ad-telemetry hosts to `127.0.0.1` for the engine's Chrome only (`adResolverRules()` in
  `capture/src/chrome.ts`). Only those hosts: the audio CDNs, `spclient.wg.spotify.com`, pathfinder and the login must
  stay reachable or playback breaks instead of the advert. Off by default; the preflight is what actually guarantees an
  advert never reaches the library.
- The FLAC file is written while the song plays, so its STREAMINFO length is only final after ffmpeg exits; a client that
  seeks during that first play may see an unknown duration. Every later play reads the finished file.
- pathfinder hashes change with web player releases — learned automatically.

## 6. Database (SQLite, `server/src/db/db.ts`)

`users`, `sessions`, `settings` (instance mode, `audio_source`), `ops` (learned queries), `tracks` (metadata), `files` (library:
ready/failed, path, size, mime, `source` = youtube|spotify, match), `library_tracks` (which songs are in whose library,
migration 5, backfilled from `plays`), `plays`, `likes`, `playlists` + `playlist_tracks` (own playlists, migration 2), `library_hidden` (Spotify items removed from Your Library in Reddify only, migration 4), `listens` (full listening history for Wrapped, migration 6), `audit` (180 days),
`tracks_fts` (contentless FTS5 for offline search). Migrations append-only.

## 7. Deployment

Recommended: Caddy in HTTP mode (`scripts/setup.sh --http-only`) behind a TLS reverse proxy with authentik forward
auth (proxy provider with intercept header auth, federated with the Android provider), `location /cast/` exempt from
auth and `proxy_buffering off` for streaming; an OIDC provider for the app login and a public PKCE provider for
Android (both with explicit grant types). See README.
