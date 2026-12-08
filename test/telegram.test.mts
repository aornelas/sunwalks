// The walk buddy's Telegram side with no network: the webhook's checks,
// the button encoding, the morning report and its buttons, and the weekly
// summary, plus the Bot API client against a fake fetch.
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.DATABASE_URL ??= "postgres://test@localhost/unused";
const { decodeButton, encodeButton, imageOf, isFromOwner, largestPhoto, secretMatches, telegramApi } = await import("../src/lib/telegram");
const { conversationText, headingOf, isComplete, kindOf, parseQuickReport, placeKeyboard, planMessage, reportStatus, scheduleText, spotsText, weekdaysText, weeklySummaryText, withStatus } =
  await import("../src/lib/walk-buddy");
const { zonedTimeToInstant } = await import("../src/lib/dates");
const { STAY_IN } = await import("../src/lib/place-scores");
import type { ButtonAction, TelegramUpdate } from "../src/lib/telegram";
import type { MorningRecord } from "../src/lib/mornings";
import type { Recommendation } from "../src/lib/recommend";
import type { Spot } from "../src/lib/spots";
import type { MorningPlan, MorningReport } from "../src/lib/walk-buddy";
import type { ScheduleRule } from "../src/lib/schedule";
import type { SunUp } from "../src/lib/skyline";

test("the webhook secret must match exactly", () => {
  assert.equal(secretMatches("s3cret", "s3cret"), true);
  assert.equal(secretMatches("s3cre", "s3cret"), false);
  assert.equal(secretMatches("S3CRET", "s3cret"), false);
  assert.equal(secretMatches(null, "s3cret"), false);
});

test("only the owner's chat gets through", () => {
  const message = (chatId: number): TelegramUpdate => ({
    update_id: 1,
    message: { message_id: 1, date: 0, chat: { id: chatId, type: "private" }, text: "hi" },
  });
  assert.equal(isFromOwner(message(42), "42"), true);
  assert.equal(isFromOwner(message(43), "42"), false);
  const tap: TelegramUpdate = {
    update_id: 2,
    callback_query: { id: "q", from: { id: 42, first_name: "A" }, data: "s:2026-10-30", message: message(42).message },
  };
  assert.equal(isFromOwner(tap, "42"), true);
  assert.equal(isFromOwner({ update_id: 3 }, "42"), false, "an update with no chat is dropped");
});

test("buttons round-trip and reject anything malformed", () => {
  const actions: ButtonAction[] = [
    { kind: "walk", date: "2026-10-30", spotId: 12 },
    { kind: "stay", date: "2026-10-30" },
    { kind: "slept", date: "2026-10-30" },
    { kind: "rate", date: "2026-10-30", rating: 4 },
  ];
  for (const action of actions) {
    const data = encodeButton(action);
    assert.ok(Buffer.byteLength(data) <= 64, "callback_data is capped at 64 bytes");
    assert.deepEqual(decodeButton(data), action);
  }
  for (const bad of [undefined, "", "w:2026-10-30", "r:2026-10-30:6", "r:2026-10-30:0", "s:2026-10-30:1", "z:2026-10-30:1", "x:2026-10-30:1", "w:20261030:1"]) {
    assert.equal(decodeButton(bad), null, `${bad} should be rejected`);
  }
});

function spot(id: number, name: string): Spot {
  return { id, name, kind: "vantage", notes: null, lat: null, lon: null, minutesHome: null, walkMinutes: null, loopMinutes: 0, createdAt: new Date(0) };
}

const rec: Recommendation = {
  category: "Foggy",
  confidence: 0.8,
  confidence_note: "7 of 9 Foggy forecasts held",
  spot: "Glen Canyon",
  on_foot: false,
  reason: "Fog suits the forest.",
  alternatives: [{ spot: "Twin Peaks", reason: "Might be above it." }],
  insights: ["Fog suits the forest.", "Rated it 5 the last two Foggy mornings"],
  message: "Foggy tomorrow, marine layer at 900 ft. Glen Canyon.",
};

// 7:24:40 am in San Francisco.
const sunrise = new Date("2026-10-30T14:24:40Z");
const LA = "America/Los_Angeles";
/** No sightings: the sun is taken to be up at the calculated sunrise. */
const unseen: SunUp = { at: sunrise, sunrise, height: 0, basis: "none", mornings: 0 };
/** Seen three times: the skyline there holds the sun back 9 minutes. */
const seen: SunUp = { at: new Date(sunrise.getTime() + 9 * 60_000), sunrise, height: 1.4, basis: "nearby", mornings: 3 };

test("the evening plan is bullets: the pick, the forecast, sun up, when to leave, then the evidence", () => {
  const text = planMessage(
    "2026-10-30",
    rec,
    { sunUp: seen, forecastReason: "Marine layer to 900 ft. Above it if you go high, grey if you don't.", minutesThere: 20, mode: null },
    LA,
  );
  assert.equal(
    text,
    [
      "Fri 30",
      "• Go: Glen Canyon (alt: Twin Peaks)",
      "• Forecast: Foggy, marine layer to 900 ft; held 7 of 9",
      "• Sun up 7:33 AM over the skyline there (7:24 at the horizon; seen 3 times)",
      // 7:33:40 less 20 minutes there and 3 to spare is 7:10:40, rounded down.
      "• Leave 7:10 AM (20 min there)",
      "• Fog suits the forest",
      "• Rated it 5 the last two Foggy mornings",
    ].join("\n"),
  );
});

test("with no sightings yet the plan times everything from the calculated sunrise, and says so", () => {
  const text = planMessage("2026-10-30", rec, { sunUp: unseen, forecastReason: null, minutesThere: 20, mode: null }, LA);
  assert.match(text, /• Sun up 7:24 AM \(no sightings here yet\)\n• Leave 7:01 AM \(20 min there\)/);
  const rough = planMessage("2026-10-30", rec, { sunUp: { ...seen, basis: "rough", mornings: 1 }, forecastReason: null, minutesThere: 20, mode: null }, LA);
  assert.match(rough, /• Sun up 7:33 AM over the skyline there \(7:24 at the horizon; rough, from 1 sighting at other times of year\)/);
});

test("the plan says so when the pick's travel time isn't set, or when it's Home", () => {
  const unset = planMessage("2026-10-30", rec, { sunUp: unseen, forecastReason: null, minutesThere: null, mode: null }, LA);
  assert.match(unset, /• Leave: travel time to Glen Canyon isn't set\n/);
  assert.match(unset, /• Forecast: Foggy; held 7 of 9\n/);
  const home = planMessage(
    "2026-10-30",
    { ...rec, spot: STAY_IN, alternatives: [], confidence_note: "No Wet forecasts checked against a photo yet" },
    { sunUp: seen, forecastReason: null, minutesThere: 20, mode: null },
    LA,
  );
  assert.match(home, /• Go: Home\n/);
  assert.match(home, /; no Wet forecasts checked against a photo yet\n/);
  assert.match(home, /• Sun up 7:33 AM from the window \(7:24 at the horizon; seen 3 times\)/);
  assert.doesNotMatch(home, /Leave/);
});

test("for a spot that can be walked to or driven to, the plan says which, and leaves by that trip", () => {
  const walk = planMessage("2026-10-30", { ...rec, on_foot: true }, { sunUp: unseen, forecastReason: null, minutesThere: 30, mode: "foot" }, LA);
  // 7:24:40 less 30 and 3 is 6:51:40.
  assert.match(walk, /• Leave 6:51 AM on foot \(30 min there\)/);
  const drive = planMessage("2026-10-30", rec, { sunUp: seen, forecastReason: null, minutesThere: 14, mode: "car" }, LA);
  // 7:33:40 less 14 and 3 is 7:16:40.
  assert.match(drive, /• Leave 7:16 AM by car \(14 min there\)/);
});

test("the place buttons put last night's suggestions first and Home last, two to a row", () => {
  const spots = [spot(1, "Telegraph Hill"), spot(2, "Glen Canyon"), spot(3, "Twin Peaks")];
  const keyboard = placeKeyboard("2026-10-30", spots, ["Twin Peaks", "Glen Canyon", STAY_IN, "Gone Spot"]);
  assert.deepEqual(
    keyboard.inline_keyboard.map((row) => row.map((b) => b.text)),
    [["Twin Peaks", "Glen Canyon"], ["Telegraph Hill", STAY_IN]],
  );
  assert.deepEqual(decodeButton(keyboard.inline_keyboard[0][0].callback_data), { kind: "walk", date: "2026-10-30", spotId: 3 });
  assert.deepEqual(decodeButton(keyboard.inline_keyboard[1][1].callback_data), { kind: "stay", date: "2026-10-30" });
});

test("a caption that's only a rating, or a known place and a rating, is a quick report", () => {
  const names = ["Twin Peaks", "Crissy Field", "Pier", "Pier 4"];
  const parse = (caption: string) => parseQuickReport(caption, names);

  for (const n of [1, 2, 3, 4, 5]) assert.deepEqual(parse(String(n)), { place: null, rating: n, sunUp: null });
  assert.deepEqual(parse(" 4\n"), { place: null, rating: 4, sunUp: null });
  for (const caption of ["Twin Peaks, 5", "twin peaks,5", "Twin  Peaks 5", "Twin Peaks , 5", "Twin Peaks\n5"]) {
    assert.deepEqual(parse(caption), { place: "Twin Peaks", rating: 5, sunUp: null }, caption);
  }
  assert.deepEqual(parse("home, 3"), { place: STAY_IN, rating: 3, sunUp: null });
  assert.deepEqual(parse("Pier 4, 2"), { place: "Pier 4", rating: 2, sunUp: null });
  assert.equal(parse("Pier 4"), null, "a spot's name ending in a number isn't a rating");
});

test("a quick report can end with when the sun came up", () => {
  const names = ["Twin Peaks", "Pier 4"];
  const parse = (caption: string) => parseQuickReport(caption, names);
  for (const caption of ["4, sun up by 7:20", "4 sun up 7:20", "4, up 7:20", "4, up at 7:20", "4, 7:20am", "4 7:20 a.m.", "4; Sun Up By 7.20"]) {
    assert.deepEqual(parse(caption), { place: null, rating: 4, sunUp: "07:20" }, caption);
  }
  assert.deepEqual(parse("Twin Peaks, 4, sun up by 7:20"), { place: "Twin Peaks", rating: 4, sunUp: "07:20" });
  assert.deepEqual(parse("Pier 4, 2, up 6:58"), { place: "Pier 4", rating: 2, sunUp: "06:58" });
  // A bare time, an afternoon, or a time with nothing else isn't taken.
  for (const caption of ["4, 7:20", "4, sun up 7:75", "4, sun up 1:20", "sun up 7:20", "Pier 4, up 7:20"]) {
    assert.equal(parse(caption), null, caption);
  }
});

test("any other caption is left to Claude", () => {
  const others = ["", " ", "0", "6", "10", "45", "4.5", "-4", "4, windy", "took it at 7:5", "Twin Peaks", "Twin Peaks, 6", "Twin Peaks 15", "Twin Peaks5", "New Overlook, 5", "yesterday 4", "Slept in, 3"];
  for (const caption of others) assert.equal(parseQuickReport(caption, ["Twin Peaks"]), null, caption);
});

function report(overrides: Partial<MorningReport>): MorningReport {
  return { date: "2026-10-30", photos: 0, place: null, sleptIn: false, rating: null, note: null, ...overrides };
}

test("a report needs a photo, a place and a rating, and says what's missing", () => {
  assert.equal(isComplete(report({ photos: 1, place: "Telegraph Hill", rating: 4 })), true);
  assert.equal(isComplete(report({ photos: 1, place: STAY_IN, rating: 5 })), true);
  assert.equal(isComplete(report({ sleptIn: true })), true, "slept in is a whole answer");
  assert.equal(isComplete(report({ photos: 0, place: "Telegraph Hill", rating: 4 })), false);

  assert.equal(reportStatus(report({ photos: 1 })), "Where were you?");
  assert.equal(reportStatus(report({ photos: 1, place: "Telegraph Hill" })), "Telegraph Hill. How was it?");
  assert.equal(reportStatus(report({ place: STAY_IN, rating: 5 })), "Home, 5 of 5. Send the photo when you can.");
  assert.equal(reportStatus(report({ photos: 2, place: "Telegraph Hill", rating: 4 })), "Telegraph Hill, 4 of 5.");
  assert.equal(reportStatus(report({ sleptIn: true })), "Slept in.");
});

test("a tap's status line replaces the previous one", () => {
  const once = withStatus("Fri 30: got it, a foggy sky.", "Where were you?");
  const twice = withStatus(once, "Glen Canyon. How was it?");
  assert.equal(twice, "Fri 30: got it, a foggy sky.\n\n✓ Glen Canyon. How was it?");
  assert.equal(headingOf(twice), "Fri 30: got it, a foggy sky.");
});

test("updates are classified for the log, and images sent as files count as photos", () => {
  const base = { message_id: 1, date: 0, chat: { id: 1, type: "private" } };
  assert.equal(kindOf({ update_id: 1, message: { ...base, text: "/plan" } }), "command");
  assert.equal(kindOf({ update_id: 1, message: { ...base, text: "went to Crissy" } }), "text");
  assert.equal(kindOf({ update_id: 1, message: { ...base, photo: [{ file_id: "a", file_unique_id: "b", width: 1, height: 1 }] } }), "photo");
  const asFile = { ...base, document: { file_id: "d", file_unique_id: "du", mime_type: "image/jpeg", file_name: "PXL_1.jpg" } };
  assert.equal(kindOf({ update_id: 1, message: asFile }), "photo");
  assert.deepEqual(imageOf(asFile), { fileId: "d", uniqueId: "du", original: true });
  assert.equal(imageOf({ ...base, document: { file_id: "p", file_unique_id: "pu", mime_type: "application/pdf" } }), null);
  assert.equal(kindOf({ update_id: 1, callback_query: { id: "q", from: { id: 1, first_name: "A" } } }), "button");
});

test("the largest photo size is the one downloaded", () => {
  const sizes = [
    { file_id: "s", file_unique_id: "s", width: 90, height: 60 },
    { file_id: "l", file_unique_id: "l", width: 1280, height: 853 },
    { file_id: "m", file_unique_id: "m", width: 320, height: 213 },
  ];
  assert.equal(largestPhoto(sizes).file_id, "l");
});

function morning(overrides: Partial<MorningRecord>): MorningRecord {
  return {
    date: "2026-10-25",
    forecast: null,
    forecastSource: "live",
    ceilingFt: null,
    snapshot: null,
    observed: null,
    drama: null,
    spot: null,
    stayedIn: false,
    sleptIn: false,
    rating: null,
    note: null,
    ...overrides,
  };
}

test("the weekly summary counts the seven mornings before today", () => {
  const text = weeklySummaryText(
    "2026-11-01",
    [
      morning({ date: "2026-10-10", forecast: "Foggy", observed: "Foggy" }), // before the week: overall only
      morning({ date: "2026-10-26", forecast: "Foggy", observed: "Foggy", spot: "Glen Canyon", rating: 4 }),
      morning({ date: "2026-10-28", forecast: "Stunning", observed: "Nice", spot: "Twin Peaks", rating: 5 }),
      morning({ date: "2026-10-30", forecast: "Wet", stayedIn: true }),
      morning({ date: "2026-10-31", sleptIn: true }),
      morning({ date: "2026-11-01", spot: "Twin Peaks", rating: 1 }), // today: not yet part of the week
    ],
    ["/memories/preferences.md"],
  );
  const lines = text.split("\n");
  assert.equal(lines[0], "What I learned, Oct 25 – 31");
  assert.equal(lines[1], "2 mornings out, 1 at home, 1 slept in; 3 unreported. Average rating 4.5 of 5.");
  assert.equal(lines[2], "Best: Wed 28, at Twin Peaks, 5 of 5.");
  assert.equal(lines[3], "This week's forecasts held on 1 of 2 mornings with a photo.");
  assert.match(lines[4], /^So far: 0 of 1 Stunning forecasts held \(too few to go on\); 2 of 2 Foggy forecasts held \(too few to go on\)\.$/);
  assert.equal(lines[5], "Preferences updated: preferences.md.");
});

test("the Bot API client posts JSON and surfaces Telegram's errors", async () => {
  const calls: { url: string; body: unknown }[] = [];
  const fakeFetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null });
    if (url.endsWith("/sendMessage")) return Response.json({ ok: true, result: { message_id: 7 } });
    if (url.includes("/file/")) return new Response(Buffer.from("jpeg"));
    return Response.json({ ok: false, description: "Bad Request: chat not found" }, { status: 400 });
  }) as typeof fetch;
  const api = telegramApi("TOKEN", { base: "https://tg.test", fetch: fakeFetch });

  assert.deepEqual(await api.call("sendMessage", { chat_id: 1, text: "hi" }), { message_id: 7 });
  assert.equal(calls[0].url, "https://tg.test/botTOKEN/sendMessage");
  assert.deepEqual(calls[0].body, { chat_id: 1, text: "hi" });
  await assert.rejects(api.call("getChat", { chat_id: 2 }), /getChat failed: Bad Request: chat not found/);
  assert.equal((await api.download("photos/file_1.jpg")).toString(), "jpeg");
  assert.equal(calls[2].url, "https://tg.test/file/botTOKEN/photos/file_1.jpg");
});

test("weekdays read as runs, Monday first", () => {
  assert.equal(weekdaysText([1, 2, 3, 4, 5]), "Mon–Fri");
  assert.equal(weekdaysText([0, 6]), "Sat, Sun");
  assert.equal(weekdaysText([0, 1, 2, 3, 4, 5, 6]), "every day");
  assert.equal(weekdaysText([1, 3, 4, 5]), "Mon, Wed–Fri");
});

// Friday Oct 30, 2026: sunrise 7:33, a school day.
const TZ = "America/Los_Angeles";
const friday: MorningPlan = {
  rule: { label: "school day", backBy: "07:50", stayMinutes: 5 },
  backBy: zonedTimeToInstant("2026-10-30", "07:50", TZ),
  sunrise: zonedTimeToInstant("2026-10-30", "07:33", TZ),
};

test("/spots shows each timing and whether it fits the next morning", () => {
  const spots = [
    { ...spot(1, "Treasure Island"), minutesHome: 5 },
    { ...spot(2, "Crissy Field"), minutesHome: 10, loopMinutes: 15 },
    spot(3, "Telegraph Hill"),
    { ...spot(4, "Glen Canyon"), minutesHome: 5, walkMinutes: 15 },
  ];
  const text = spotsText("2026-10-30", spots, friday);
  assert.match(text, /^Fri 30: sunrise 7:33 AM, school day, back by 7:50 AM, 5 min out\./);
  assert.match(text, /✓ Treasure Island: 5 min home\. Home by 7:43 AM, 7 min before 7:50 AM\./);
  assert.match(text, /✗ Crissy Field: 10 min home, 15 min walk there\. Home at 8:03 AM, 13 min after 7:50 AM\./);
  assert.match(text, /\? Telegraph Hill: timing not set\./);
  assert.match(
    text,
    /✓ Glen Canyon: 5 min home by car or 15 on foot\. Home by 7:43 AM, 7 min before 7:50 AM\. On foot, home at 7:53 AM, 3 min after 7:50 AM\./,
  );
  assert.match(text, /tell me in words/);

  const saturday = { ...friday, rule: { label: "weekend", backBy: null, stayMinutes: 20 }, backBy: null };
  assert.match(spotsText("2026-10-31", spots, saturday), /\n\nTreasure Island: 5 min home\.\nCrissy Field: 10 min home, 15 min walk there\.\nTelegraph Hill: timing not set\.\nGlen Canyon: 5 min home by car or 15 on foot\.\n\n/);
});

test("/schedule lists weekly rules, then exceptions by date", () => {
  const rule = (o: Partial<ScheduleRule>): ScheduleRule => ({
    id: 1, label: "school day", weekdays: [1, 2, 3, 4, 5], startDate: null, endDate: null, backBy: "07:50", stayMinutes: 5, createdAt: new Date(0), ...o,
  });
  const text = scheduleText(
    "2026-10-30",
    [
      rule({ id: 2, label: "weekend", weekdays: [0, 6], backBy: null, stayMinutes: 20 }),
      rule({}),
      rule({ id: 4, label: "thanksgiving break", weekdays: [0, 1, 2, 3, 4, 5, 6], startDate: "2026-11-23", endDate: "2026-11-27", backBy: null, stayMinutes: 20 }),
      rule({ id: 3, label: "no school", weekdays: [3], startDate: "2026-11-11", endDate: "2026-11-11", backBy: null, stayMinutes: 20 }),
    ],
    friday,
  );
  assert.equal(
    text,
    [
      "Fri 30: sunrise 7:33 AM, school day, back by 7:50 AM, 5 min out.",
      "Every week:\nschool day: Mon–Fri, back by 7:50 AM, 5 min out.\nweekend: Sat, Sun, no time to be back, 20 min out.",
      "Exceptions:\nno school: Wed Nov 11, no time to be back, 20 min out.\nthanksgiving break: Mon Nov 23 to Fri Nov 27, no time to be back, 20 min out.",
      "To change any of this, tell me in words.",
    ].join("\n\n"),
  );
  assert.match(scheduleText("2026-10-30", [], { ...friday, rule: { label: "no schedule set", backBy: null, stayMinutes: 15 }, backBy: null }), /No schedule yet/);
});

test("the conversation reads oldest first, with the bot as You and long messages cut", () => {
  const at = (hhmm: string) => zonedTimeToInstant("2026-10-30", hhmm, TZ);
  const text = conversationText(
    [
      { at: at("13:37"), from: "bot", text: "Added Rincon Park. How long does it take to get home from there?" },
      { at: at("13:38"), from: "owner", text: "12" },
      { at: at("13:40"), from: "bot", text: "x".repeat(700) },
    ],
    TZ,
  );
  const lines = text.split("\n");
  assert.equal(lines[0], "[1:37 PM] You: Added Rincon Park. How long does it take to get home from there?");
  assert.equal(lines[1], "[1:38 PM] Owner: 12");
  assert.equal(lines[2].length, "[1:40 PM] You: ".length + 601);
});
