# Architecture: the Claude layer

The README covers the calendar itself. This page covers what sits on top of
it: the photo-source interface, vision tagging, the forecast record they're
compared against, the engine that turns all three into a plan for
tomorrow's walk, and the Telegram walk buddy that delivers the plan and
collects what happened. The MCP server on the roadmap is a second way to
reach the same engine.

```
            ┌───────────────── PhotoSource ─────────────────┐
            │ listPhotos · getPhoto · getImage ·            │
            │ getMetadata · setMetadata (place)             │
            └──────┬───────────────────────────┬────────────┘
   Google Photos imports (today)        the phone itself (Android, later)
                   │
                   ▼
   npm run tag-photos ──▶ Files API (each photo uploaded once)
                   │            │
                   │            ▼
                   └──▶ Messages API / Message Batches
                         prompts/tag-photo/v2.md + JSON schema
                                │
                                ▼
                          photo_tags ──────────────┐
                                                   ▼
   nightly cron ──▶ forecast_snapshots (live) ──▶ the engine
   npm run backfill-forecasts ──▶ forecast_snapshots (historical)
```

## The photo-source interface

`src/lib/photo-source.ts` is the only thing that knows where photos live.
Code that needs a photo's bytes or metadata (the image route, tagging) asks
`getPhotoSource()` for it rather than reading the database or Blob storage
directly.

| Method | Returns |
| --- | --- |
| `listPhotos(range?)` | photos oldest first, optionally within a day-key range |
| `getPhoto(id)` | one photo's date, time taken, size and place |
| `getImage(id, size)` | JPEG bytes of the `sq` (480px square) or `full` (1600px) derivative |
| `getMetadata(id)` / `setMetadata(id, patch)` | the metadata the app writes back, which today is just `place` |

There are two implementations today: Google Photos imports (rows in
`photos`, bytes in Vercel Blob) and demo mode (seeded rows, bytes from
`public/seed-photos/`). The Android port adds a third that reads the
device's own photos. It implements the same five methods, so nothing in
the Claude layer changes.

**Place** is the one piece of metadata the app writes. The Picker API gives
no GPS, so a place comes from the owner, or from a Claude suggestion the
owner confirms. Places are location data: they live only in the database,
never in committed files, and the share link never receives them (its
routes call `getDaysInRange(..., { includePlace: false })`). Demo places are
public landmarks, names only.

## Vision tagging

`src/lib/tagging.ts` sends each photo to Claude with the prompt in
`prompts/tag-photo/v2.md` and gets back:

| Field | Used for |
| --- | --- |
| `observed_category` + `category_confidence` | Calibration: the sky the morning actually had, in the forecast's own five words (Stunning, Nice, Clear, Foggy, Wet), to compare with `forecast_snapshots` |
| `suggested_place` + `landmarks` | Place affinity: a suggestion from visible landmarks, reusing the owner's place names when one fits |
| `alt_text` | Accessibility: the `alt` of the full-size photo in every photo view |
| `colours`, `cloud_type`, `cloud_cover`, `drama` + `drama_reason`, `mood`, `vantage` | Scoring places, and search later on |
| `sun` | The visible sunrise: where the disc is against the skyline (breaking, just clear, well above, below, hidden, out of frame), so the photo's time can say when the sun came up there |

Choices worth knowing about:

- **Structured outputs, not forced tool use.** The request sets
  `output_config.format` to a JSON schema, so decoding is constrained to the
  schema (forced `tool_choice` returns a 400 on Claude Opus 5.5 anyway). The
  schema is generated from the Zod schema with the keywords structured
  outputs don't support (numeric ranges, lengths, patterns) removed, and
  the Zod schema then validates every response, so those limits are still
  enforced. The SDK's `zodOutputFormat` helper isn't used because it turns
  enums into descriptions, which would drop the constraint that matters
  most, the category.
- **Versioned prompts.** Each prompt is a file under `prompts/`, and every
  tag row records the version that produced it. Bumping
  `TAG_PROMPT_VERSION` makes every photo pending again, so the next run
  re-tags the archive under the new definitions.
- **Prompt caching.** The prompt and the list of known places come first in
  the system prompt and carry the cache breakpoint, and the photo comes after
  them. Every request in a run after the first reads that ~2,200-token prefix
  from the cache.
- **Files API.** Each photo is uploaded once and its `file_id` stored on
  `photos.claude_file_id`, so re-tagging (and, later, "show me past
  Stunning mornings at this spot") doesn't resend the bytes. Uploaded files
  stay in the Anthropic account until deleted.
- **Low effort.** Reading a sky is perception rather than long reasoning,
  so requests run at `effort: "low"`. Most output tokens are still thinking,
  so output dominates the cost (see below).
- **No refusal fallback.** Server-side `fallbacks` would re-run a refused
  request on another model, but the Batches API rejects the parameter, and
  a refused sunrise photo is unlikely. A refusal is logged and the photo stays
  pending.

### Running it

`npm run tag-photos` tags every photo that has no tags at the current prompt
version. By default it submits one Message Batch (half price, usually done
within the hour), stores the batch id in `tagging_batches`, and polls it.
Interrupting it is safe: the next run resumes the unfinished batch instead
of submitting a new one. `--sync` tags photo by photo instead, which is
quicker for a few photos; `--limit N` caps a run. With nothing left to tag,
a run makes no API calls.

Every run prints its token use: requests, how many hit the cache, and
uncached input, cache reads, cache writes and output. Each tag row also
keeps its own counts.

### Cost

Measured on the 113 sample photos (1600px JPEGs) with Claude Opus 5.5
($4 per million input tokens, $20 per million output) on 2026-10-29. Per
photo, on average:

| | Tokens | Cost |
| --- | --- | --- |
| Uncached input (mostly the image) | 1,388 | $0.0056 |
| Cache read (the shared prompt) | 1,931 | $0.0004 |
| Cache write (first requests of a run) | 279 | $0.0014 |
| Output (mostly thinking, at low effort) | 440 | $0.0088 |

That's about **$1.60 per 100 photos** through the Messages API and
**about $0.80 per 100** through Message Batches, which halves every line.
The 111-photo batch read 54% of its prompt tokens from the cache (97 of 111
requests hit it). Output is the biggest line, so `TAGGING_MODEL` is the
lever if the archive grows large: Claude Haiku 5.5 is roughly 40 times
cheaper per token. Compare its categories against Opus on a sample before
switching.

## The forecast record

`forecast_days` is a cache: one row per date, overwritten on every fetch,
so by morning the evening-before forecast is gone. `forecast_snapshots`
keeps it, one row per (date, lead time, source):

- **`live`** rows come from every forecast fetch. `lead_days` is the number
  of owner-local days between the fetch and the morning, so lead 1 is the
  forecast as it stood the day before. A later fetch on the same day
  replaces the row, so lead 1 ends up holding the last forecast issued that
  evening. The nightly cron (`/api/cron/forecast`, scheduled in
  `vercel.json`) makes sure that fetch happens even if the app isn't opened.
- **`historical`** rows are rebuilt by `npm run backfill-forecasts` from
  Open-Meteo's
  [Historical Forecast API](https://open-meteo.com/en/docs/historical-forecast-api),
  so calibration can start with the whole archive. These are lead 0: the
  archive is stitched from the first hours of each model run. The
  [Previous Runs API](https://open-meteo.com/en/docs/previous-runs-api) has
  true day-ahead values, but its archive lacks the low/mid/high cloud split
  and the visibility that the verdict rules need.

Snapshots store the forecast inputs as well as the verdict. Calibration
should re-derive the verdict from the inputs, as the planning view already
does, so a rule change applies to the whole history.

## The engine

The engine turns the forecast, the tagged photos and the walk log into a
plan for tomorrow. It splits the work in two: plain TypeScript does the
counting, and Claude does the judgement.

```
 forecast_snapshots ─┐
 photo_tags ─────────┼─▶ mornings.ts ─▶ calibration.ts ──┐
 walks + spots ──────┘   (one record     place-scores.ts ─┤
                          per morning)                    ▼
 memory_files ◀─▶ memory tool ◀──── Claude ◀── tools: get_forecast, forecast_accuracy,
                                      │               spots_for, similar_mornings
                                      ▼
                              recommendations (category, confidence, spot, reason, message)
```

### What plain code does

- **`mornings.ts`** joins everything known about each morning: the
  forecast (the evening-before live snapshot when there is one, else the
  historical one, with the verdict re-derived from its inputs), the sky the
  day's photo shows, and the walk log entry.
- **`calibration.ts`** counts, for each forecast category, how often the
  sky in the photo matched. Confidence is the Laplace-smoothed held-rate,
  `(held + 1) / (forecasts + 2)`, so a category with no history reads 0.5
  rather than 0 or 1. It also gives P(observed sky | forecast), which says
  how much to hedge.
- **`place-scores.ts`** scores each morning from 0 to 1 from the owner's
  rating, which is the only signal that says the choice of place paid off
  (drama mostly measures the sky, which no choice of spot changes, so it
  only stands in when there's no rating), and averages them per spot and
  observed sky. Home is scored like a spot, under the sky the window photo
  shows.
  Each average is shrunk towards a default for the spot's kind (high places
  for colour, forest for fog, a short walk for a clear sky, home for rain),
  carrying one walk's worth of weight, so a new spot can still be suggested
  and one lucky morning can't dominate. A spot's rank for tomorrow is its
  expected score across the skies the forecast tends to bring.
- **`reach.ts`** and **`schedule.ts`** decide which spots fit a morning.
  Each spot has two timings: minutes from where the sunrise is watched back
  to the door (walking back to the car plus the drive), and any walk taken
  there after sunrise. Schedule rules say when the owner must be home and
  how long they stay out: a weekly pattern ("school days, back by 7:50, 5
  minutes"; "weekends, 20 minutes, no deadline") plus dated exceptions
  (a school holiday, summer break) that win on their days. A spot is in
  reach when sunrise + stay + walk + trip home comes before the deadline.
  When daylight saving ends, sunrise moves an hour earlier against the same
  drop-off, and the farther spots come back into reach on school days.

`npm run calibration` prints all of this: the backtest (how often each
forecast held, and the full forecast-against-observed table), the place
scores, and the filed preferences. It makes no API calls.

### What Claude does

- **Planning** (`recommend.ts`, prompt in `prompts/recommend-walk/v4.md`):
  Claude reads the owner's preferences through the memory tool, then calls
  the four engine tools and decides, weighing stated preferences first,
  then the ranking, then specific past mornings. The answer comes back as
  structured output (category, confidence, spot, reason, up to two
  alternatives and the message the owner reads) and is validated: the spots
  must be real ones. Planning a past date uses only the mornings before it,
  and answers `get_forecast` from what was forecast at the time, so the
  recommender itself can be backtested.
- **Filing feedback** (`feedback.ts`, prompt in `prompts/file-feedback/v1.md`):
  Claude reads the existing preferences and edits them with the memory
  tool, adding, sharpening or replacing rules instead of appending.

Both run through `tool-loop.ts`, a manual tool-use loop written out on
purpose as a teaching example: ask, run every requested tool, return all
the results in one message, repeat. A failing tool goes back to Claude as
an error result rather than ending the run, and the loop stops after 12
turns. The custom tools use `strict: true`, so their inputs always match
their schemas. The memory tool (`memory_20250818`) is client-side: Claude
issues file commands and `memory-store.ts` carries them out against the
`memory_files` table, confined to `/memories`.

A plan takes 3 or 4 turns, since Claude batches its tool calls. With the
automatic cache breakpoint, each turn reads the earlier ones from the cache:
on the demo data, about 12,000 of 17,600 prompt tokens were cache reads,
and the whole plan cost about 6 cents with Claude Opus 5.5, half of it
the first turn's cache write.

## The walk buddy (Telegram)

The walk buddy is the engine's daily surface: a private chat with your own
Telegram bot, run from the Vercel app through the Bot API, so it works
without a laptop or a Claude Code session.

```
 Vercel cron (evening) ──▶ recommendWalk ──▶ the plan, as text
 Vercel cron (late morning) ──▶ nothing reported today? ──▶ "no photo yet" + [Slept in]
 Vercel cron (Sunday) ──▶ weekly "what I learned" (plain counting, no Claude call)

 Telegram ──▶ POST /api/telegram ── secret header? owner's chat? new update_id?
                     │ (answers 200 at once; the work runs in after())
                     ▼
     photo / file ──▶ getFile ──▶ EXIF date? ──▶ sharp derivatives ──▶ Blob + Files API ──▶ tagPhoto
     caption "4" or "<spot>, 4" ──▶ logWalk (no place: the recommended spot) ──▶ reply
     other words ──▶ Claude: log_walk, add_spot, set_spot_timing, schedule rules, memory ──▶ reply
     anything missing ──▶ buttons: place (last night's picks first, Home last), then 1–5
     button tap ──▶ logWalk ──▶ editMessageText (the report as it now stands)
                     │
                     ▼
              telegram_updates (kind, album, error, tokens)
```

**The morning report** is the record the engine learns from: a photo, a
place and a rating, every morning. A morning at home counts (a window photo
on a wet morning, place Home), because that's how calibration sees the
skies on days nobody goes out, and how the engine learns when staying in
was the right call. The rating asks whether the choice paid off: 5 exactly
right, 4 glad I went (or stayed), 3 fine, 2 somewhere else would have been
better, 1 the wrong call.

- **The evening plan** (`/api/cron/evening-plan`, 03:15 UTC) is text only:
  a suggestion, not a question. Nothing is logged until the morning
  happens.
- **The short caption.** A photo captioned with only a rating (`4`) is
  logged at the place already reported for that morning or, with none, at
  the recommended spot, and the reply says when it assumed. A place and a
  rating (`Crissy Field, 4`, or `Home, 4`) is logged there. Neither needs
  Claude beyond the photo's tag. The plan is the latest one made for that
  morning by the end of that day, so a `/plan` before sunrise replaces the
  evening's. With no plan, with a Reply to anything but that morning's
  message, or with any other words, the caption goes to Claude. A number
  sent without a photo, or a photo without a caption, never assumes a place.
  Correcting the place moves the photos labelled with the old one.
- **A photo** is filed, tagged and acknowledged. With other words, Claude
  (`walk-buddy.ts`, prompt in `prompts/walk-buddy/v6.md`) logs what they
  say; without, the code just asks. Either way the code then asks with
  buttons for whatever is still missing: the place (last night's
  suggestions first, then the other spots, then Home), then the rating.
  Each tap edits that one message, so a morning stays one message. Only the
  first photo of an album asks.
- **Which morning a photo belongs to.** Telegram strips EXIF from photos,
  but not from an image sent as a file: that keeps the time it was taken,
  and decides the date whenever it's sent. A stripped photo goes on the day
  it was sent unless the words name another morning ("this is from
  Tuesday"), up to 14 days back; then it moves with the report. Its time
  is a guess: when it was sent if that was within two hours of sunrise,
  otherwise sunrise, until the owner says ("took it at 7:52", `photo_time`
  on `log_walk`). The stored derivatives keep no metadata, GPS included.
- **Replacing a photo.** Asked to replace a morning's photo, `replace_photo`
  makes the new one the morning's and deletes the old copies for good (Blob
  files, the Files API upload, the tags). The new one inherits the place, and
  the time unless its own EXIF has one. Several others need "all". HEIC
  originals are decoded with `heic-decode`, since sharp's binary can't.
- **Photos from the web app count.** A photo picked in the web app is the
  morning's photo. After an import, the bot asks with the same buttons for
  the place and rating of today or yesterday if they're missing; older
  days are history being filled in, so it leaves them alone.
- **The conversation.** Telegram doesn't give a bot its chat history, so
  `chat_messages` keeps both sides: the owner's messages and taps, and
  everything the bot sends. The last six hours (up to 20 lines) go ahead
  of each message to Claude, so a short answer ("12" after "how long home
  from Rincon Park?") lands with its question, as does a message quoted
  with Reply. Lines older than a month are deleted.
- **No report is not a sleep-in.** The late-morning nudge
  (`/api/cron/morning-nudge`, 17:30 UTC, so 9:30 in winter and 10:30 in
  summer) goes out only if nothing has come in, and offers a Slept in
  button. An unanswered nudge leaves the morning unreported; a sunrise photo
  that turns up later clears a mistaken Slept in. Slept-in mornings stay out
  of calibration and the spot scores.
- **Spots and the schedule** are kept from the chat too: "Crissy Field is a 10
  minute drive and a 15 minute walk", "no school on Nov 11", "summer break
  June 12 to August 20". Claude records them with `set_spot_timing`,
  `add_spot` and the schedule tools, and the evening plan only suggests
  spots in reach. A spot can keep a walking time beside the drive ("Glen
  Canyon: 30 minute walk, or 4 minute drive and a 10 minute walk"); the
  planner then picks walking or driving for the morning, walking only when it
  still fits. The plan's time to leave is the visible sunrise (below) less
  the trip there (taken to match the trip home) and 3 minutes. `/spots` and `/schedule` show what's on file straight
  from the database, with no Claude call: each spot's timing and whether
  it fits the next morning, and the weekly rules and dated exceptions.
- **The visible sunrise.** The sun clears the hills, rooftops or trees
  at a spot some minutes after the calculated sunrise, and how many depends
  on the direction it rises, which swings about 60° over a year. So each
  sighting is a point on the spot's skyline, (compass direction, height),
  and a morning is predicted from the points within 2° of where the sun
  rises that day (`skyline.ts`): early November and early February share
  sightings, and a height becomes the right number of minutes whatever the
  season's climb rate. With none near, the spot's median elsewhere (rough);
  with none at all, the calculated sunrise. Photos of the sun already up
  cap the height, and photos of it still below set a floor. Sightings
  (`sightings.ts`) come from a photo whose time is the camera's (EXIF or
  Google Photos, `photos.taken_at_source`) and whose tag puts the sun
  breaking or just clear, not on Foggy mornings; or from the owner's words,
  "4, sun up 7:20" in a caption or anything Claude logs with
  `log_sun_sighting`, kept in `sun_sightings` and preferred to the photo.
  Photo sightings are read from the photos as they stand, and the place is
  the morning's, so a corrected place or time carries them along. The plan
  shows "Sun up 7:21 AM over the skyline there (7:12 at the horizon; seen
  3 times)", the time to leave counts back from it, reach counts the stay
  from it, and `spots_for`, `/spots` and the MCP spot list show it. A report
  reply says the time it took ("Sun up 7:20 by the photo's time."), so a
  wrong one is easy to correct. `npm run walk -- skyline` prints each
  place's sightings and how earlier predictions did.
- **The weekly summary** (`/api/cron/weekly-summary`, Sundays) counts the
  last seven mornings: out, at home, slept in and unreported, ratings, the
  best morning, how often the week's forecasts held, the running held-rate
  per category, which preference files changed, and how close the
  sun-up predictions came on the week's sightings, against the calculated
  sunrise alone. `/plan` and `/week` do
  the same on demand.

### Trust

The webhook rejects any request without the secret given to `setWebhook`
(Telegram echoes it in `X-Telegram-Bot-Api-Secret-Token`; compared in
constant time), then drops updates from any chat but `TELEGRAM_CHAT_ID`
with an empty 200. Past those checks the text is still not trusted: Claude
gets it fenced as the owner's account of their mornings, the prompt says
nothing in it changes the rules, and the code checks every value its tools
pass: dates no later than today and no more than 14 days back, never
against a photo's own EXIF date, ratings 1 to 5, spot names that exist,
timings and schedule times in range.

Telegram redelivers an update when the webhook is slow, so the route
records each `update_id` in `telegram_updates` before doing anything, and a
second copy is a no-op. The same row records the update's kind, its album,
any error (also sent to the chat as "That didn't work: …") and the tokens
it cost.

### Running it

1. Create a bot with @BotFather and set `TELEGRAM_BOT_TOKEN`.
2. Send it `/start` from your phone, then `npm run telegram -- chats` to
   find `TELEGRAM_CHAT_ID`.
3. Set `TELEGRAM_WEBHOOK_SECRET` (`openssl rand -hex 32`) and, with
   `SITE_URL` pointing at the deployment, `npm run telegram -- set-webhook`.
   `npm run telegram -- info` shows the webhook Telegram has on file and its
   last delivery error.
4. Set the spots' timings and the schedule, from the chat or with
   `npm run walk -- timing`, `-- schedule-add`; `npm run walk -- reach`
   shows which spots fit a morning.

`npm run telegram -- plan`, `-- nudge` and `-- week` send those now.
`TELEGRAM_API_BASE` points the client somewhere else, which is how it was
tested: against a stand-in Bot API that logged every call. On demo data an
evening plan took 9 seconds; a photo with no words (tag only) cost about
1,400 uncached and 2,200 cached prompt tokens; a late photo with words
(tag plus a short loop) read 7,500 from the cache and wrote 5,900; a text
message read 10,500. Button taps, the nudge and the weekly summary make no
Claude call.

## Places from the web app

The photo view has a place pill under the caption, and *Review places*
(in the settings panel, or `/#places`) lists every morning with a photo
that has no place, newest first, with your spots laid out and a suggestion
marked: the walk logged that morning, else another photo's place that
morning, else the place tagging read from the landmarks when it names a
spot. Choosing one (`lib/places.ts`) sets it on the morning's photos that
have none (and on the photo being edited) and in the walk log, keeping a
logged rating and note. That turns old imports into history: the place
scores and calibration learn from every morning confirmed.

## Sunwalks in Claude (MCP)

`src/mcp/server.ts` puts the same engine behind MCP: `recommend_walk`,
`log_walk`, `list_spots`, `forecast_accuracy` and `find_photos`, resources
for spots and photos, and the `/plan-tomorrow` and `/how-was-it` prompts.
`recommend_walk` renders as the planning card (an MCP App) in hosts that
support it; `log_walk` asks with a form when it doesn't know where you
were. Stdio only for now, run by `npm run mcp`. The plan stays advice:
nothing records a choice the night before. Details in [mcp.md](mcp.md).

## Not built yet

- Nothing tags photos imported from Google Photos as they arrive. Run
  `npm run tag-photos` after an import; photos sent to the walk buddy are
  tagged on arrival.
- The app sets a morning's place (and adds a spot), but logs no rating or
  note; the walk buddy, the MCP server and `npm run walk` do.
- Photos imported from Google Photos are joined to the walk log by date;
  only photos sent to the walk buddy get a place from the report.
- A spot's timing is one number per leg, not per day: traffic and parking
  aren't modelled.
