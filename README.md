# Sunwalks

A personal calendar where every day square is the sunrise photo you were out
for that morning. Photos come from Google Photos; days you didn't make it out
stay empty, so the calendar is the streak. At night, a planning view reads
tomorrow's forecast so you can plan your walk accordingly.

<p align="center">
  <img src="docs/screenshots/desktop-month.png" alt="Desktop month view with the stats rail" width="100%">
</p>

<p align="center">
  <img src="docs/screenshots/mobile-month.png" alt="Mobile month view" width="24%">
  <img src="docs/screenshots/mobile-photo.png" alt="Photo view, multi-shot morning" width="24%">
  <img src="docs/screenshots/mobile-planning.png" alt="Planning view for tomorrow's sunrise" width="24%">
  <img src="docs/screenshots/mobile-year.png" alt="Year view" width="24%">
</p>

<p align="center">
  <img src="docs/screenshots/mcp-card.png" alt="The planning card from the Sunwalks MCP server: a Clear forecast at 9% confidence and three spots, each with a past photo" width="62%">
  <img src="docs/screenshots/walk-buddy.png" alt="The Telegram walk buddy: the evening plan, the morning's photo, and buttons asking where it was taken" width="29%">
</p>

> Screenshots use the bundled sample photos in [demo mode](#quickstart-demo-mode-no-google-account).
> These are AI-generated stand-ins (see [Credits](#credits)), not real photos.
> The planning card is the MCP server's real card, rendered with a demo
> plan. The walk buddy chat is a mock-up: the messages and buttons come from
> the bot's own code run on the demo data, but the chat around them is
> drawn, not a Telegram screenshot.

## Features

- **Week / Month / Year zoom** with animated transitions, a "sunwalk days
  only" filter that collapses empty days, and this/best stats for the week,
  month and year.
- **Sky and place filters.** Show only the mornings that were *Stunning*, or
  the ones at a given spot. A matching day keeps its own day photo.
- **Photo view** with multi-shot mornings, a chosen "day photo",
  swipe-down to dismiss, and a landscape mode that unlocks rotation only while a photo
  is open. A place pill under the caption sets where that morning was, and
  *Review places* (side panel, settings, or `/#places`) works through every
  morning that has no place yet, with a suggestion for each.
- **Planning view** for tomorrow morning: first light, sunrise and end of golden
  hour (solar maths via `suncalc`), cloud layers and conditions from
  [Open-Meteo](https://open-meteo.com/), and a one-word verdict (*Stunning*,
  *Nice*, *Clear*, *Foggy*, *Wet*) with a week-ahead strip.
- **A walk planner that learns** (Claude API). Each photo is tagged with the
  sky it actually showed, the forecast is checked against it, and an evening
  plan suggests where to walk tomorrow from what has worked before.
- **Telegram walk buddy.** The evening plan arrives as a message, and the
  morning's photo, place and rating are reported back the same way: caption
  the photo `4` for the recommended spot, or `Crissy Field, 4` for another.
- **Sunwalks in Claude.** An MCP server lets Claude Desktop and Claude Code
  plan a walk, log a morning or search the archive (see
  [docs/mcp.md](docs/mcp.md)).
- **Unlisted share link.** Anyone with the URL gets a read-only, `noindex`
  copy of the calendar. You can revoke it or generate a new one.
- **Installable PWA**, tuned for Android/Chrome: safe-area insets, the
  hardware back button closes overlays, 48dp touch targets, and `?d=today`
  deep links.
- **Single owner by design.** One Google account signs in; everyone else sees
  only what the share link exposes.

## How it was built: Claude Design → Claude Code

The application code in this repo was written with
[Claude Code](https://claude.com/claude-code), working from design specs
produced in Claude Design. The git history is the build log; it covers
five days in August 2026.

| Step | What happened | Where to look |
| --- | --- | --- |
| Design | A Claude Design prototype plus a written handoff: layout, tokens, states and suggested architecture | [`design_handoff_sunrise_calendar/README.md`](design_handoff_sunrise_calendar/README.md) |
| One-shot build | The whole app, implemented from the handoff in a single pass | commit *"One shot implementation"* |
| Platform pass | Android/Pixel plumbing spec, then implementation | [`ANDROID_UPDATE.md`](design_handoff_sunrise_calendar/ANDROID_UPDATE.md) |
| Motion | Nine named motions with exact timings and curves, then implementation | [`MOTION.md`](design_handoff_sunrise_calendar/MOTION.md) and the interactive `Sunrise Motion (standalone).html` |
| Planning | Forecast screen and verdict rules, then implementation | [`PLANNING.md`](design_handoff_sunrise_calendar/PLANNING.md) |
| Rebrand | New icon set and the rename to Sunwalks | [`design_handoff_sunwalks_icon/`](design_handoff_sunwalks_icon/ICON.md) |

The real-world problems show up in the history too:

- **The Google Photos Library API shutdown.** It was retired mid-project; see
  [below](#google-photos-access) for the redesign it forced.
- **A storage migration.** Photos moved from local disk to Vercel Blob.
- **A multi-commit hunt for a shared-element animation "ghost".** It included
  a temporary on-screen debug panel, which was later removed.

## Stack

Next.js 16 (App Router) · React 19 · TypeScript · Drizzle ORM + Postgres
(Neon in production) · Vercel Blob (private store) for photo bytes ·
hand-rolled Google OAuth · Google Photos **Picker API** · Open-Meteo +
`suncalc` · Claude API (vision tagging) · CSS Modules, no UI framework.

## Architecture

```
 Google Photos Picker ──(owner picks)──▶ /api/picker/session/* ──▶ src/lib/ingest.ts
                                                                     │  480px square + 1600px full
                                                                     ▼
 Postgres (Drizzle) ◀── photo rows, days ──┘          Vercel Blob (private) ◀── image bytes
      │                                                    │
      ▼                                                    ▼
 /api/days, /api/stats, /api/day-keys          /api/photos/[id]/image (streams bytes)
      │                                                    │
      └──────────────▶ CalendarApp (client) ◀──────────────┘
                              ▲
 Open-Meteo + suncalc ──▶ /api/planning ──▶ PlanningView
```

- **Data model** (`src/db/schema.ts`):
  - `photos`: one row per imported shot, with the date and the time it was
    taken.
  - `days`: one row per date that has photos, plus the chosen day photo.
  - `owner_account`: the single owner and their encrypted Google refresh
    token.
  - `sessions` and `share_links`: sign-in sessions and unlisted share tokens.
  - `sync_log`: a record of each import.
  - `forecast_days`: a cache of fetched forecasts for the planning view.
  - `forecast_snapshots`: what the forecast said about each morning, kept
    per lead time (1 = the evening before), so it can later be compared
    with the sky the photo actually shows.
  - `photo_tags`: Claude's reading of each photo: the sky category it
    actually was, alt text, colours, drama, mood and a place suggestion.
  - `tagging_batches`: Message Batches in flight, so a re-run resumes them.
  - `spots` and `walks`: named places, and the walk log (where you went,
    or that you stayed in, with a rating and a note). A spot's kind
    (*Somewhere high*, *Short walk*, *Forest*, *Waterfront*) is the
    planner's starting guess at which skies suit it. Two kinds are never
    recommended: *Travel*, a morning away from home, which is also left out
    of everything the engine learns; and *Geocache*, where the cache chose
    the place, so the spot isn't scored but its sky still counts towards the
    forecast calibration.
  - `memory_files`: the preferences Claude has filed with its memory tool.
  - `recommendations`: the latest plan for each morning.
- **Photos go through one interface.** `src/lib/photo-source.ts` is the seam
  between the app and wherever photos live (Google Photos imports today,
  the phone itself on Android). See [docs/architecture.md](docs/architecture.md)
  for it and the rest of the Claude layer.
- **Auth**: Google OAuth is used only to identify the owner and to call the
  Picker API. `src/proxy.ts` redirects unauthenticated page loads to
  `/login`, and every owner API route re-checks the session in
  `requireOwner()`.
- **Sharing**: `/s/[token]` and `/api/s/[token]/*` are read-only mirrors of
  the owner APIs, gated by an active share token instead of a session.
- **Image URLs are capability URLs.** `/api/photos/[id]/image` is public so
  the share page can render photos; photo ids are long, unguessable Google
  media ids.
- **"Day" boundaries** are computed in `APP_TIMEZONE` (`src/lib/dates.ts`),
  not UTC, so a 6 AM photo lands on the right square.

## Quickstart (demo mode, no Google account)

Demo mode seeds about 130 days of captures from 12 bundled sample photos,
skips auth, and serves images from `public/seed-photos/`. With it you can
click through every screen without any credentials.

Requires Node 20.9+ and Postgres.

```bash
git clone https://github.com/aornelas/sunwalks.git && cd sunwalks
npm install
docker compose up -d          # or any local Postgres
cp .env.example .env          # defaults point at the compose database
```

Set `DEMO_MODE=true` in `.env`, then:

```bash
npm run db:push               # create the schema
npm run db:seed               # demo data (wipes the demo tables first)
npm run dev
```

Open http://localhost:3000.

To try vision tagging on the sample photos, add an `ANTHROPIC_API_KEY` to
`.env`, then:

```bash
npm run tag-photos -- --sync --limit 3   # a few photos, one request each
npm run tag-photos                       # the rest, as one Message Batch
npm run backfill-forecasts               # what the forecast said each morning
```

Both scripts are safe to re-run: photos already tagged with the current
prompt version, and mornings that already have a forecast, are skipped.
Tagging the ~115 sample photos as a batch costs about $1.

The seed also logs a walk for each sample morning, so the walk planner has
history to learn from:

```bash
npm run calibration                      # how often each forecast held, and which spots work (no API calls)
npm run feedback -- "Telegraph Hill is perfect for Stunning days"
npm run recommend                        # tomorrow's walk, showing each tool Claude calls
npm run recommend -- --date 2026-10-22   # a past morning, using only what was known then
npm run walk -- log 2026-10-30 "Telegraph Hill" --rating 5
```

`npm run db:seed -- --walks-only` resets the spots and walks without
touching the photos or their tags.

The sample photos are rebuilt with `npm run sample-photos -- <dir>`, which
crops and resizes any folder of 16:9 images and strips their metadata
(EXIF, GPS, XMP, IPTC). `npm run sample-photos -- --check` fails if any
committed image carries metadata.

> **Never set `DEMO_MODE=true` in production.** It disables the owner check
> on every route.
>
> **Env precedence gotcha.** `npm run db:seed` reads only `.env`, but
> `next dev` also loads `.env.local`, which wins. If you've run
> `vercel env pull`, `.env.local` may point the dev server at your production
> database. Keep demo settings in `.env` and delete or rename `.env.local`
> while demoing.

## Real setup (your own Google Photos)

### Google Photos access

The original design assumed the Photos **Library** API: point the app at an
album and sync it daily. Google
[removed that access](https://developers.google.com/photos/support/updates)
on 2025-03-31 (`photoslibrary.readonly`, `albums.list` and
`mediaItems.search` now return 403). The replacement **Picker API** is a
one-time, user-present selection flow, so:

- **No automatic sync.** Every import is you opening the picker ("Add
  photos"). It supports multi-select (up to 2000 items), so a first bulk
  import and later top-ups each take one pass. See
  `src/hooks/usePickerImport.ts` (create session → open picker → poll →
  import).
- **Photos are copied at import time.** A picked item's `baseUrl` expires
  after about an hour, so a square (480px) and a full (1600px) derivative are
  downloaded once and stored in a private Vercel Blob store
  (`src/lib/storage.ts`). After that they're served through
  `/api/photos/[id]/image`.

### Steps

1. **Google Cloud Console.**
   - Enable the **Google Photos Picker API**. Not the "Photos Library API";
     that's the retired one.
   - Create an OAuth client of type *Web application*.
   - Add `{SITE_URL}/api/auth/google/callback` as an authorized redirect URI.
   - On the consent screen, add the
     `https://www.googleapis.com/auth/photospicker.mediaitems.readonly`
     scope.
   - Use user type **External** and add yourself as a test user. Otherwise
     personal accounts get "Access blocked".
2. **Vercel Blob.** Create a Blob store and set `BLOB_READ_WRITE_TOKEN`.
3. **Fill in `.env`** (see below), keeping `DEMO_MODE=false`. Run
   `npm run db:push` and then `npm run dev`.
4. **Sign in and import.** Visit `/login`, sign in, then pick your sunrise
   photos on `/onboarding`.
5. **Lock the owner slot.** Set `OWNER_EMAIL` to your address so no other
   Google account can claim it.
6. **Mind the 7-day token expiry.** While the consent screen is in
   *Testing*, Google expires refresh tokens after 7 days, so you'll need to
   re-sign-in (Settings → Change). Publishing the app to *Production* ends
   that. A single-user app doesn't need Google's verification, though you'll
   see a one-time "unverified app" screen.

### Environment variables

| Variable | Required | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | yes | Postgres connection string |
| `APP_SECRET` | yes | Passphrase for the AES-256 key that encrypts the stored Google refresh token (`openssl rand -base64 32`) |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | real mode | OAuth client from the steps above |
| `BLOB_READ_WRITE_TOKEN` | real mode | Vercel Blob store for imported photos |
| `SITE_URL` | yes | Public origin; used for the OAuth redirect and share links |
| `OWNER_EMAIL` | recommended | Restricts sign-in to this Google account |
| `APP_TIMEZONE` | no | IANA zone that defines a "day" (default `America/Los_Angeles`) |
| `OWNER_LAT` / `OWNER_LON` | no | Location for the planning forecast (defaults to San Francisco) |
| `DEMO_MODE` | no | `true` = seeded local preview, no auth |
| `ANTHROPIC_API_KEY` | for Claude features | Claude API key for tagging, walk plans and the walk buddy |
| `TAGGING_MODEL` | no | Model for tagging (default `claude-opus-5-5`) |
| `RECOMMEND_MODEL` | no | Model for walk plans and feedback (default `claude-opus-5-5`) |
| `CRON_SECRET` | production | Authenticates Vercel's calls to the cron jobs |
| `TELEGRAM_BOT_TOKEN` | for the walk buddy | Bot token from @BotFather; unset turns the bot off |
| `TELEGRAM_CHAT_ID` | for the walk buddy | Your chat with the bot; every other chat is ignored (`npm run telegram -- chats` finds it) |
| `TELEGRAM_WEBHOOK_SECRET` | for the walk buddy | Shared with Telegram by `npm run telegram -- set-webhook`; the webhook rejects requests without it |

### Deploying

The app runs on Vercel as-is:

1. Import the repo into Vercel.
2. Attach a Postgres database (e.g. Neon from the Vercel Marketplace) and a
   Blob store.
3. Set the variables above.
4. Run `npm run db:push` against the production `DATABASE_URL` once (and
   again after pulling a schema change).

`vercel.json` schedules four jobs:

- `/api/cron/forecast`, nightly at 03:00 UTC (8 PM Pacific in summer),
  records the evening-before forecast even on days the app isn't opened.
- `/api/cron/evening-plan`, at 03:15 UTC, sends tomorrow's walk plan to
  the Telegram walk buddy.
- `/api/cron/morning-nudge`, at 17:30 UTC (9:30 AM Pacific in winter),
  asks for the morning's photo if nothing has been reported.
- `/api/cron/weekly-summary`, Sundays at 16:00 UTC, sends what the
  calibration learned that week.

The Telegram jobs do nothing until the `TELEGRAM_*` variables are set.
To turn the bot on, see [the walk buddy](docs/architecture.md#the-walk-buddy-telegram).

## Project layout

```
src/app/                 routes: calendar, /login, /onboarding, /s/[token] share page
src/app/api/             auth, picker sessions + import, days/stats, planning,
                         share links, image proxy, /api/s/[token]/* read-only mirrors
src/components/calendar/ CalendarApp (state) + mobile/web shells, zoom views,
                         photo views, planning view, settings sheet
src/lib/                 dates + grid maths, Google OAuth/Picker client, ingest,
                         Blob storage, stats, weather + verdict rules, crypto, session
src/db/                  Drizzle schema
src/lib/photo-source.ts  the interface between the app and wherever photos live
src/lib/tagging.ts       vision tagging: schema, request, validation
src/lib/recommend.ts     the walk planner: tools over the engine's data, run by tool-loop.ts
src/lib/calibration.ts   how often each forecast held; place-scores.ts: which spots suit which skies
src/lib/walk-buddy.ts    the Telegram bot: evening plan, morning reports (photo, place, rating),
                         nudge, weekly summary; telegram.ts is the Bot API client
src/lib/reach.ts         which spots fit a morning, from spot timings and schedule.ts's rules
src/mcp/                 the MCP server (tools, resources, prompts) and the planning card;
                         see docs/mcp.md
prompts/                 versioned prompts (tag-photo, recommend-walk, file-feedback, walk-buddy)
scripts/                 seed, tag-photos, backfill-forecasts, recommend, calibration,
                         feedback, walk, telegram, mcp, sample-photos
test/                    unit tests (`npm test`); the Claude API is mocked
design_handoff_*/        the Claude Design specs this was built from
```

## Known gaps

- **Places have to come from you.** The Picker API exposes no location
  data. A photo sent to the walk buddy takes the spot you logged; for
  imported photos, set the place in the photo view, or confirm a morning at
  a time in *Review places* (suggestions come from the walk log, the
  morning's other photos, or the landmarks tagging recognised). Each place
  you set also goes into the walk log, so the planner learns from it.
- **No AVIF/WebP or Display P3.** Imported photos are the sRGB JPEGs Google
  serves; re-encoding on import isn't implemented.
- **No automatic sync.** This is a Google platform restriction (see above).
- **Built for one person in one place.** The verdict copy assumes coastal fog
  ("marine layer"), and the Android tuning targeted a Pixel 10 Pro XL.

## Roadmap

This work turns the planning view from "is it worth going out?" into
"where should I walk?", and gives every kind of morning a good answer. Most
of it has shipped; a remote MCP server and native Android are what's left.

- **Walk planning that learns** (Claude API)
  - *Done:* a photo-source interface between the app and wherever photos
    live; vision tagging of each sunrise (colours, cloud type, alt text,
    which category the sky actually turned out to be, and a place suggestion
    from visible landmarks) with a Batch API backfill; and a record of what
    the forecast said each evening, backfilled from Open-Meteo's archive.
  - *Done:* the engine. A walk log and named spots, calibration and place
    scores in plain TypeScript, preferences kept with Claude's memory tool,
    and a recommender that runs as an explicit tool loop.
  - *Done:* an evening recommendation of where to walk tomorrow, starting
    from these defaults and replacing them with what has worked for you:
    - *Stunning* or *Nice*: a high vantage point.
    - *Clear*: a short walk.
    - *Foggy*: a forest walk, for the "tree rain" as fog condenses on the
      leaves (or somewhere high enough to get above a shallow marine layer).
    - *Wet*: enjoy staying in bed!
  - *Done:* learning from every morning: how often each forecast came true (shown
    as a confidence), which spots worked for which sky, and what you tell it
    ("Telegraph Hill is perfect for Stunning days").
- **Telegram walk buddy** (*done*): the evening plan arrives as a message,
  suggesting only spots you can get back from in time (school days,
  weekends and holidays each have their own deadline). Each morning a photo
  (from the window counts), the place and a 1–5 rating make the report; a
  caption with only the rating means the recommended spot. The
  bot asks with buttons for anything missing, files late photos on the
  right morning, and a weekly message says what it has learned.
- **Sunwalks in Claude** (MCP, *done* for Claude Desktop and Claude Code):
  an MCP server over the same engine, so Claude can plan a walk, log a
  morning (asking with a form for anything missing) or search the archive,
  with tomorrow's planning card rendered inside the conversation as an MCP
  App. A remote version for claude.ai and the phone is next. See
  [docs/mcp.md](docs/mcp.md).
- **Native Android**: read sunrise photos straight from the device instead
  of importing them, plus home-screen widgets.

## Credits

The sample photos in `public/seed-photos/` and `design_handoff_sunrise_calendar/assets/`,
and the photos visible in the screenshots, were generated with Google's
Nano Banana (Gemini image model) as stand-ins for real sunrise photos. They
aren't covered by the MIT license; use them freely, no rights reserved.

## License

Code is [MIT](LICENSE). The generated sample photos are excluded; see
[Credits](#credits).
