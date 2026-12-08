// When the sun actually comes up at a spot: not at the calculated sunrise,
// when it crosses the true horizon, but when it clears the hills, rooftops
// or trees in front of the owner. That's a fixed height in each compass
// direction, and the sun rises in a different direction each season (about
// 59° in June to 120° in December, here). So each sighting is kept as a
// point on the spot's skyline, (direction, height), and a morning is
// predicted from the points near the direction the sun rises that day.
// Mirrored dates (early November, early February) share a direction, so
// they share sightings, and a height turns into the right number of
// minutes whatever the season's climb rate.
//
// Plain maths, no database: lib/sightings.ts loads the points.

import * as SunCalc from "suncalc";

/** The sun's apparent radius: its top edge is what clears the skyline first. */
const SUN_RADIUS_DEG = 0.266;

/** How far either side of the day's direction a sighting still counts as the same stretch of skyline. */
export const AZIMUTH_WINDOW_DEG = 2;

const MINUTE = 60_000;

export interface SkylinePoint {
  /** Compass degrees, north 0, east 90. */
  azimuth: number;
  /** Degrees above the true horizon, as seen; about 0 at the calculated sunrise. */
  height: number;
}

/** Where the top of the sun is at an instant, as seen (refraction included, as suncalc gives it). */
export function sunTop(at: Date, lat: number, lon: number): SkylinePoint {
  const p = SunCalc.getPosition(at, lat, lon);
  return { azimuth: p.azimuth, height: p.altitude + SUN_RADIUS_DEG };
}

/**
 * When the top of the sun reaches `height` on the morning of `sunrise`. The
 * sun only climbs in the morning, so a bisection over an hour before to
 * three after finds it; a skyline below the horizon (a summit over the sea)
 * comes out before the calculated sunrise. Rounded to the second.
 */
export function clearsAt(sunrise: Date, height: number, lat: number, lon: number): Date {
  let lo = sunrise.getTime() - 60 * MINUTE;
  let hi = sunrise.getTime() + 180 * MINUTE;
  if (sunTop(new Date(lo), lat, lon).height >= height) return new Date(lo);
  if (sunTop(new Date(hi), lat, lon).height < height) return new Date(hi);
  while (hi - lo > 1000) {
    const mid = (lo + hi) / 2;
    if (sunTop(new Date(mid), lat, lon).height < height) lo = mid;
    else hi = mid;
  }
  return new Date(Math.round(hi / 1000) * 1000);
}

export type SightingKind = "exact" | "by" | "after";

/**
 * One morning's evidence at a place: the sun cleared the skyline at `at`
 * (exact), was already up by then (by), or was still below it then (after).
 */
export interface Sighting extends SkylinePoint {
  date: string;
  /** A spot's name, or Home. */
  place: string;
  at: Date;
  kind: SightingKind;
  source: "owner" | "photo";
}

/**
 * How sure the prediction is: sightings in the same direction; only
 * sightings in other directions (coarse); only photos of the sun already
 * up or not yet up, which bound it; or nothing, so the calculated sunrise.
 */
export type SunUpBasis = "nearby" | "rough" | "bounds" | "none";

export interface SunUp {
  /** When the sun clears the skyline, by the prediction. */
  at: Date;
  /** The calculated sunrise, at the true horizon. */
  sunrise: Date;
  /** The skyline height used, in degrees. */
  height: number;
  basis: SunUpBasis;
  /** Mornings the height comes from (sightings near this direction, or anywhere for rough). */
  mornings: number;
}

export function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function near(points: Sighting[], azimuth: number): Sighting[] {
  return points.filter((p) => Math.abs(p.azimuth - azimuth) <= AZIMUTH_WINDOW_DEG);
}

/** The skyline height in one direction, from a place's sightings, and what it rests on. */
export function skylineHeight(sightings: Sighting[], azimuth: number): { height: number; basis: SunUpBasis; mornings: number } {
  const exact = sightings.filter((s) => s.kind === "exact");
  const close = near(exact, azimuth);
  let estimate: { height: number; basis: SunUpBasis; mornings: number } =
    close.length > 0
      ? { height: median(close.map((s) => s.height)), basis: "nearby", mornings: close.length }
      : exact.length > 0
        ? { height: median(exact.map((s) => s.height)), basis: "rough", mornings: exact.length }
        : { height: 0, basis: "none", mornings: 0 };

  // Photos of the sun already up cap the skyline in that direction; photos
  // of it still below set a floor. Where they disagree with each other,
  // neither is trusted.
  const bounds = near(sightings, azimuth);
  const ups = bounds.filter((s) => s.kind === "by").map((s) => s.height);
  const downs = bounds.filter((s) => s.kind === "after").map((s) => s.height);
  const cap = ups.length ? Math.min(...ups) : Infinity;
  const floor = downs.length ? Math.max(...downs) : -Infinity;
  if (floor <= cap) {
    const bounded = Math.min(Math.max(estimate.height, floor), cap);
    if (bounded !== estimate.height) {
      estimate = {
        height: bounded,
        basis: estimate.basis === "nearby" ? "nearby" : "bounds",
        mornings: estimate.basis === "nearby" ? estimate.mornings : ups.length + downs.length,
      };
    }
  }
  return estimate;
}

/**
 * When the sun clears the skyline at a place on the morning of `sunrise`,
 * from that place's sightings. The direction that matters is where the sun
 * is as it clears, a degree or so on from where it rose, so the estimate is
 * refined once from there.
 */
export function predictSunUp(sunrise: Date, sightings: Sighting[], lat: number, lon: number): SunUp {
  let estimate = skylineHeight(sightings, sunTop(sunrise, lat, lon).azimuth);
  let at = clearsAt(sunrise, estimate.height, lat, lon);
  if (estimate.basis !== "none") {
    estimate = skylineHeight(sightings, sunTop(at, lat, lon).azimuth);
    at = clearsAt(sunrise, estimate.height, lat, lon);
  }
  // With nothing to go on, the calculated sunrise itself (not a near-zero height's time).
  if (estimate.basis === "none") at = sunrise;
  return { at, sunrise, ...estimate };
}

/** "seen 3 times", "rough, from 5 sightings at other times of year", or that there are none. */
export function basisText(s: Pick<SunUp, "basis" | "mornings">): string {
  switch (s.basis) {
    case "nearby":
      return s.mornings === 1 ? "seen once" : `seen ${s.mornings} times`;
    case "rough":
      return `rough, from ${s.mornings === 1 ? "1 sighting" : `${s.mornings} sightings`} at other times of year`;
    case "bounds":
      return "from photos of the sun before and after";
    case "none":
      return "no sightings here yet";
  }
}

export interface SunCheck {
  date: string;
  place: string;
  /** Minutes the sun came up after the prediction made from earlier mornings (negative: before). */
  errorMinutes: number;
  /** Minutes after the calculated sunrise, what the old plan would have been off by. */
  lateMinutes: number;
  basis: SunUpBasis;
}

/**
 * Each exact sighting scored against the prediction the earlier mornings at
 * its place would have made, so the weekly summary can say whether the
 * skyline is earning its keep.
 */
export function checkPredictions(
  sightings: Sighting[],
  sunriseOn: (date: string) => Date,
  lat: number,
  lon: number,
): SunCheck[] {
  return sightings
    .filter((s) => s.kind === "exact")
    .map((s) => {
      const sunrise = sunriseOn(s.date);
      const earlier = sightings.filter((o) => o.place === s.place && o.date < s.date);
      const predicted = predictSunUp(sunrise, earlier, lat, lon);
      return {
        date: s.date,
        place: s.place,
        errorMinutes: (s.at.getTime() - predicted.at.getTime()) / MINUTE,
        lateMinutes: (s.at.getTime() - sunrise.getTime()) / MINUTE,
        basis: predicted.basis,
      };
    });
}
