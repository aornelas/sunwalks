// Sightings of the sun clearing the skyline, as lib/skyline.ts uses them.
// Two sources, owner first:
//
//   the owner's words, "sun up 7:20" (a caption, or anything Claude reads),
//   kept in sun_sightings, one per morning;
//
//   the morning's photos: a photo whose time is the camera's (or the
//   owner's) and whose tag puts the sun breaking or just clear of the
//   skyline times it; one with the sun well up says it was up by then, and
//   one with it still below says it wasn't up yet. Foggy mornings are left
//   out, since the fog, not the skyline, decided when the sun showed.
//
// Photo sightings aren't stored: they're read from the photos and tags as
// they stand, so a moved, retimed or replaced photo is always current. The
// place is the photo's own (or the morning's), so a corrected place carries
// its sightings with it.

import { and, eq, inArray, isNotNull, ne } from "drizzle-orm";
import { db } from "@/db";
import { photoTags, photos, spots, sunSightings, walks } from "@/db/schema";
import { formatTime, zonedTimeToInstant } from "./dates";
import { env } from "./env";
import { STAY_IN } from "./place-scores";
import { sunriseOn } from "./schedule";
import { checkPredictions, predictSunUp, sunTop, type Sighting, type SightingKind, type SunCheck, type SunUp } from "./skyline";
import type { SunPosition } from "./tagging";

/** What each tag's sun position says about the photo's time. */
const KIND_FOR: Partial<Record<SunPosition, SightingKind>> = {
  breaking: "exact",
  just_clear: "exact",
  well_above: "by",
  below: "after",
};

/** A photo time good enough to time a sunrise by. */
const TRUSTED_TIMES = ["camera", "owner"] as const;

export interface MorningSighting {
  date: string;
  /** The morning's place, or null while nobody's said. */
  place: string | null;
  at: Date;
  kind: SightingKind;
  source: "owner" | "photo";
}

/**
 * Each morning's evidence: the owner's word if they gave one, otherwise the
 * earliest photo that times it, plus any photos that bound it.
 */
export function morningSightings(
  owner: { date: string; at: Date; kind: SightingKind }[],
  photoRows: { date: string; at: Date; sun: string | null; place: string | null }[],
  placeOn: Map<string, string>,
): MorningSighting[] {
  const said = new Set(owner.map((o) => o.date));
  const out: MorningSighting[] = owner.map((o) => ({ ...o, place: placeOn.get(o.date) ?? null, source: "owner" }));
  const timed = new Set<string>();
  for (const p of [...photoRows].sort((a, b) => a.at.getTime() - b.at.getTime())) {
    const kind = p.sun ? KIND_FOR[p.sun as SunPosition] : undefined;
    if (!kind || said.has(p.date)) continue;
    const place = p.place ?? placeOn.get(p.date) ?? null;
    // The earliest photo that times a morning at a place is its sighting.
    if (kind === "exact") {
      const key = `${p.date}|${place}`;
      if (timed.has(key)) continue;
      timed.add(key);
    }
    out.push({ date: p.date, place, at: p.at, kind, source: "photo" });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date) || a.at.getTime() - b.at.getTime());
}

/** Where the owner was each morning they reported: a spot, or Home. */
async function placesByDate(): Promise<Map<string, string>> {
  const rows = await db
    .select({ date: walks.date, stayedIn: walks.stayedIn, spot: spots.name })
    .from(walks)
    .leftJoin(spots, eq(spots.id, walks.spotId))
    .where(eq(walks.sleptIn, false));
  return new Map(rows.flatMap((r) => (r.stayedIn ? [[r.date, STAY_IN] as const] : r.spot ? [[r.date, r.spot] as const] : [])));
}

async function loadMorningSightings(dates?: string[]): Promise<MorningSighting[]> {
  if (dates?.length === 0) return [];
  const [owner, photoRows, placeOn] = await Promise.all([
    db
      .select()
      .from(sunSightings)
      .where(dates ? inArray(sunSightings.date, dates) : undefined),
    db
      .select({ date: photos.date, at: photos.takenAt, sun: photoTags.sun, place: photos.place })
      .from(photos)
      .innerJoin(photoTags, eq(photoTags.photoId, photos.id))
      .where(
        and(
          isNotNull(photoTags.sun),
          inArray(photos.takenAtSource, [...TRUSTED_TIMES]),
          ne(photoTags.observedCategory, "Foggy"),
          dates ? inArray(photos.date, dates) : undefined,
        ),
      ),
    placesByDate(),
  ]);
  return morningSightings(owner, photoRows, placeOn);
}

/**
 * How high a skyline can plausibly be, in degrees. A sighting outside this
 * isn't a skyline: a photo from a trip far from home (timed against the
 * wrong sky), or a time that's simply wrong.
 */
const PLAUSIBLE_HEIGHT = { min: -3, max: 15 };

/** Every sighting with a place, as points on that place's skyline. */
export async function loadSightings(): Promise<Sighting[]> {
  return (await loadMorningSightings()).flatMap((s) => {
    if (!s.place) return [];
    const point = sunTop(s.at, env.ownerLat, env.ownerLon);
    return point.height >= PLAUSIBLE_HEIGHT.min && point.height <= PLAUSIBLE_HEIGHT.max ? [{ ...s, place: s.place, ...point }] : [];
  });
}

/** The visible sunrise at each place on a morning, from all the sightings on file. */
export function sunUpAt(sightings: Sighting[], places: string[], date: string): Map<string, SunUp> {
  const sunrise = sunriseOn(date);
  return new Map(places.map((p) => [p, predictSunUp(sunrise, sightings.filter((s) => s.place === p), env.ownerLat, env.ownerLon)]));
}

/** One place's visible sunrise, loading the sightings. */
export async function sunUpFor(place: string, date: string): Promise<SunUp> {
  return sunUpAt(await loadSightings(), [place], date).get(place)!;
}

/** How each sighting compares with what the mornings before it predicted. */
export async function sunChecks(): Promise<SunCheck[]> {
  return checkPredictions(await loadSightings(), sunriseOn, env.ownerLat, env.ownerLon);
}

/** What's on file for one morning: the sighting that times it, or else its first bound. */
export async function sightingFor(date: string): Promise<MorningSighting | null> {
  const all = await loadMorningSightings([date]);
  return all.find((s) => s.kind === "exact") ?? all[0] ?? null;
}

/** "Sun up 7:20.", "Sun up 7:20 by the photo's time.", "Sun already up at 7:25.", "Sun not up yet at 7:15." */
export function sightingText(s: Pick<MorningSighting, "at" | "kind" | "source">, timeZone: string = env.timezone): string {
  const time = formatTime(s.at, timeZone);
  switch (s.kind) {
    case "exact":
      return s.source === "photo" ? `Sun up ${time} by the photo's time.` : `Sun up ${time}.`;
    case "by":
      return `Sun already up at ${time}.`;
    case "after":
      return `Sun not up yet at ${time}.`;
  }
}

/**
 * Records (or with a null time, removes) when the owner says the sun came
 * up on a morning, "HH:MM" in their time zone. Their word beats the photos'.
 */
export async function setOwnerSighting(date: string, hhmm: string | null, kind: SightingKind = "exact"): Promise<void> {
  if (hhmm == null) {
    await db.delete(sunSightings).where(eq(sunSightings.date, date));
    return;
  }
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(hhmm)) throw new Error("The time is HH:MM, 24-hour");
  const at = zonedTimeToInstant(date, hhmm, env.timezone);
  const minutes = (at.getTime() - sunriseOn(date).getTime()) / 60_000;
  // A sun "up" an hour before sunrise or three after is a misread, not a skyline.
  if (minutes < -60 || minutes > 180) throw new Error(`${hhmm} is too far from that morning's sunrise to be when the sun came up`);
  const row = { date, at, kind, createdAt: new Date() };
  await db.insert(sunSightings).values(row).onConflictDoUpdate({ target: sunSightings.date, set: row });
}
