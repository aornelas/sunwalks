// The visible sunrise: sightings as points on a spot's skyline, and the
// morning predicted from them. Plain maths, so no database; the sighting
// rules in lib/sightings.ts are tested on rows built here.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as SunCalc from "suncalc";

process.env.DATABASE_URL ??= "postgres://test@localhost/unused";
const { checkPredictions, clearsAt, predictSunUp, skylineHeight, sunTop } = await import("../src/lib/skyline");
const { morningSightings, sightingText } = await import("../src/lib/sightings");
const { spotsText, sunCheckLine } = await import("../src/lib/walk-buddy");
import type { Sighting } from "../src/lib/skyline";
import type { Spot } from "../src/lib/spots";

// A public point in San Francisco, standing in for home.
const LAT = 37.7749;
const LON = -122.4194;
const LA = "America/Los_Angeles";
const MINUTE = 60_000;

function sunriseOn(date: string): Date {
  return SunCalc.getTimes(new Date(`${date}T20:00:00Z`), LAT, LON).sunrise as Date;
}

function sighting(date: string, at: Date, kind: Sighting["kind"] = "exact", place = "Glen Canyon"): Sighting {
  return { date, place, at, kind, source: "photo", ...sunTop(at, LAT, LON) };
}

function minutesLate(at: Date, date: string): number {
  return (at.getTime() - sunriseOn(date).getTime()) / MINUTE;
}

// 7 Dec 2026: the calculated sunrise is 7:11:51; the sun cleared the rooftops at 7:20:33.
const seenAt = new Date("2026-12-07T15:20:33Z");
const december = sighting("2026-12-07", seenAt);

test("a sighting is the skyline's height in the direction the sun cleared it, and gives the time back", () => {
  assert.ok(Math.abs(sunTop(sunriseOn("2026-12-07"), LAT, LON).height) < 0.1, "the top of the sun is on the horizon at the calculated sunrise");
  assert.ok(december.azimuth > 119 && december.azimuth < 120.5, `azimuth ${december.azimuth}`);
  assert.ok(december.height > 1.2 && december.height < 1.45, `height ${december.height}`);
  const back = clearsAt(sunriseOn("2026-12-07"), december.height, LAT, LON);
  assert.ok(Math.abs(back.getTime() - seenAt.getTime()) <= 1000);
});

test("the next morning is predicted from it, a little under 9 minutes late", () => {
  const up = predictSunUp(sunriseOn("2026-12-08"), [december], LAT, LON);
  assert.equal(up.basis, "nearby");
  assert.equal(up.mornings, 1);
  const late = minutesLate(up.at, "2026-12-08");
  assert.ok(late > 8 && late < 9.5, `${late} min`);
});

test("mirrored dates share a direction, so early November predicts early February", () => {
  const november = sighting("2026-11-07", new Date(sunriseOn("2026-11-07").getTime() + 12 * MINUTE));
  const feb = predictSunUp(sunriseOn("2027-02-04"), [november], LAT, LON);
  assert.equal(feb.basis, "nearby");
  assert.ok(Math.abs(minutesLate(feb.at, "2027-02-04") - 12) < 1.5);
  // March rises 20° further north: only a rough guess from November.
  assert.equal(predictSunUp(sunriseOn("2027-03-20"), [november], LAT, LON).basis, "rough");
});

test("with nothing seen, the sun is up at the calculated sunrise", () => {
  const up = predictSunUp(sunriseOn("2026-12-08"), [], LAT, LON);
  assert.equal(up.basis, "none");
  assert.equal(up.at.getTime(), sunriseOn("2026-12-08").getTime());
});

test("a skyline below the horizon, a summit over the sea, puts the sun up before the calculated sunrise", () => {
  const early = sighting("2026-12-07", new Date(sunriseOn("2026-12-07").getTime() - 2 * MINUTE));
  assert.ok(early.height < 0);
  assert.ok(minutesLate(predictSunUp(sunriseOn("2026-12-08"), [early], LAT, LON).at, "2026-12-08") < -1);
});

test("photos of the sun already up cap the skyline, and photos of it not yet up set a floor", () => {
  const azimuth = december.azimuth;
  const upBy = sighting("2026-12-06", new Date(sunriseOn("2026-12-06").getTime() + 5 * MINUTE), "by");
  const capped = skylineHeight([december, upBy], azimuth);
  assert.equal(capped.basis, "nearby");
  assert.equal(capped.height, upBy.height);

  const notYet = sighting("2026-12-06", new Date(sunriseOn("2026-12-06").getTime() + 6 * MINUTE), "after");
  const floored = skylineHeight([notYet], azimuth);
  assert.equal(floored.basis, "bounds");
  assert.equal(floored.height, notYet.height);

  // A floor above a cap: the photos disagree, so neither moves the estimate.
  const lateFloor = sighting("2026-12-05", new Date(sunriseOn("2026-12-05").getTime() + 15 * MINUTE), "after");
  assert.equal(skylineHeight([december, upBy, lateFloor], azimuth).height, december.height);
});

test("each sighting is scored against what the mornings before it predicted", () => {
  const second = sighting("2026-12-09", new Date(sunriseOn("2026-12-09").getTime() + 9 * MINUTE));
  const other = sighting("2026-12-08", new Date(sunriseOn("2026-12-08").getTime() + 1 * MINUTE), "exact", "Twin Peaks");
  const [first, , check] = checkPredictions([december, other, second], sunriseOn, LAT, LON);
  assert.equal(first.basis, "none");
  assert.ok(Math.abs(first.lateMinutes - 8.7) < 0.1);
  assert.equal(check.basis, "nearby", "only Glen Canyon's own earlier morning counts");
  assert.ok(Math.abs(check.errorMinutes) < 0.5, `${check.errorMinutes}`);
  assert.equal(sunCheckLine([first, check]), "2 sun-up times logged. Predicted within 0 min (median, 1 predicted); the calculated sunrise was off by 9 min.");
  assert.equal(sunCheckLine([]), null);
});

test("a morning's sighting: the owner's word first, else the earliest photo that times it, plus bounds", () => {
  const at = (hhmm: string) => new Date(`2026-12-07T${hhmm}:00-08:00`);
  const places = new Map([["2026-12-07", "Glen Canyon"], ["2026-12-06", "Home"]]);
  const photosOn = [
    { date: "2026-12-07", at: at("07:25"), sun: "well_above", place: null },
    { date: "2026-12-07", at: at("07:21"), sun: "just_clear", place: null },
    { date: "2026-12-07", at: at("07:20"), sun: "breaking", place: null },
    { date: "2026-12-07", at: at("07:15"), sun: "below", place: null },
    { date: "2026-12-07", at: at("07:30"), sun: "hidden", place: null },
    { date: "2026-12-06", at: at("07:40"), sun: "breaking", place: "Twin Peaks" },
  ];
  const fromPhotos = morningSightings([], photosOn, places);
  assert.deepEqual(
    fromPhotos.map((s) => [s.date, s.place, s.kind, s.at.toISOString().slice(11, 16)]),
    [
      ["2026-12-06", "Twin Peaks", "exact", "15:40"],
      ["2026-12-07", "Glen Canyon", "after", "15:15"],
      ["2026-12-07", "Glen Canyon", "exact", "15:20"],
      ["2026-12-07", "Glen Canyon", "by", "15:25"],
    ],
  );
  const owner = morningSightings([{ date: "2026-12-07", at: at("07:24"), kind: "exact" }], photosOn, places);
  assert.deepEqual(
    owner.filter((s) => s.date === "2026-12-07").map((s) => [s.source, s.kind]),
    [["owner", "exact"]],
  );
  assert.equal(sightingText(fromPhotos[2], LA), "Sun up 7:20 AM by the photo's time.");
  assert.equal(sightingText(owner[1], LA), "Sun up 7:24 AM.");
  assert.equal(sightingText(fromPhotos[3], LA), "Sun already up at 7:25 AM.");
  assert.equal(sightingText(fromPhotos[1], LA), "Sun not up yet at 7:15 AM.");
});

test("/spots counts the stay from when the sun is up at each spot", () => {
  const spot: Spot = {
    id: 1, name: "Glen Canyon", kind: "forest", notes: null, lat: null, lon: null,
    minutesHome: 14, walkMinutes: null, loopMinutes: 0, createdAt: new Date(0),
  };
  const sunrise = new Date("2026-12-08T15:12:30Z");
  const plan = {
    rule: { label: "school day", backBy: "07:50", stayMinutes: 10 },
    backBy: new Date("2026-12-08T15:50:00Z"),
    sunrise,
  };
  const late = { at: new Date(sunrise.getTime() + 15 * MINUTE), sunrise, height: 2.4, basis: "nearby" as const, mornings: 2 };
  const text = spotsText("2026-12-08", [spot], plan, new Map([["Glen Canyon", late]]));
  // 7:12:30 + 15 late + 10 stay + 14 home = 7:51:30, after 7:50.
  assert.match(text, /✗ Glen Canyon: 14 min home\. Sun up 7:27 AM \(seen 2 times\)\. Home at 7:52 AM, 2 min after 7:50 AM\./);
  assert.match(spotsText("2026-12-08", [spot], plan), /✓ Glen Canyon: 14 min home\. Home by 7:37 AM/);
});
