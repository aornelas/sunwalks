// Logs mornings and manages spots and the schedule from the command line
// (the Telegram walk buddy does the same from your phone):
//   npm run walk -- log 2026-10-30 "Telegraph Hill" --rating 5 --note "pink for twenty minutes"
//   npm run walk -- stayed-in 2026-10-31 --rating 4 --note "rain, good book"
//   npm run walk -- slept-in 2026-11-01
//   npm run walk -- add-spot "Glen Canyon" forest
//   npm run walk -- timing "Crissy Field" 10 --loop 15     10 min home from where you watch, a 15 min walk there
//   npm run walk -- timing "Glen Canyon" 14 --walk 30      14 min home by car, or 30 walking the whole way (--walk 0 removes it)
//   npm run walk -- spots
//   npm run walk -- schedule
//   npm run walk -- schedule-add "school day" --days 1,2,3,4,5 --back-by 07:50 --stay 5
//   npm run walk -- schedule-add "no school" --days 0,1,2,3,4,5,6 --from 2026-11-11 --stay 20
//   npm run walk -- schedule-remove 3
//   npm run walk -- reach [YYYY-MM-DD]                      which spots fit a morning (tomorrow by default)
//   npm run walk -- sun 2026-12-07 07:20 [--by|--after]     when the sun came up that morning (--clear removes it)
//   npm run walk -- skyline [YYYY-MM-DD]                    sightings per place, the sun-up times they predict, and how past predictions did
import "dotenv/config";
import { formatTime } from "../src/lib/dates";
import { env } from "../src/lib/env";
import { SPOT_KINDS, STAY_IN, type SpotKind } from "../src/lib/place-scores";
import { planningStartDate } from "../src/lib/planning";
import { HOME_TIMING, reachFor } from "../src/lib/reach";
import { addRule, listRules, morningSchedule, removeRule, sunriseOn } from "../src/lib/schedule";
import { loadSightings, setOwnerSighting, sightingFor, sightingText, sunChecks, sunUpAt } from "../src/lib/sightings";
import { basisText, median } from "../src/lib/skyline";
import { addSpot, listSpots, logWalk, setSpotTiming, timingText } from "../src/lib/spots";

const KINDS = SPOT_KINDS;
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function flag(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  return idx >= 0 ? args[idx + 1] : undefined;
}

function num(value: string | undefined): number | undefined {
  return value == null ? undefined : Number(value);
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  const rating = num(flag(args, "--rating"));
  const note = flag(args, "--note");
  switch (command) {
    case "log": {
      const [date, spot] = args;
      await logWalk({ date, spot, rating, note, source: "cli" });
      console.log(`Logged ${date}: ${spot}.`);
      break;
    }
    case "stayed-in": {
      const [date] = args;
      await logWalk({ date, stayedIn: true, rating, note, source: "cli" });
      console.log(`Logged ${date}: ${STAY_IN}.`);
      break;
    }
    case "slept-in": {
      const [date] = args;
      await logWalk({ date, sleptIn: true, note, source: "cli" });
      console.log(`Logged ${date}: slept in.`);
      break;
    }
    case "add-spot": {
      const [name, kind] = args;
      if (!KINDS.includes(kind as SpotKind)) throw new Error(`Kind must be one of: ${KINDS.join(", ")}`);
      const spot = await addSpot(name, kind as SpotKind, note);
      console.log(`Spot "${spot.name}" (${spot.kind}).`);
      break;
    }
    case "timing": {
      const [name, minutesHome] = args;
      const spot = await setSpotTiming(name, {
        minutesHome: Number(minutesHome),
        loopMinutes: num(flag(args, "--loop")),
        walkMinutes: num(flag(args, "--walk")),
      });
      console.log(`${spot.name}: ${timingText(spot)}.`);
      break;
    }
    case "spots":
      for (const s of await listSpots()) {
        console.log(`${s.name} (${s.kind}; ${timingText(s)})${s.notes ? `: ${s.notes}` : ""}`);
      }
      break;
    case "schedule":
      for (const r of await listRules()) {
        const when = r.startDate ? `${r.startDate}${r.endDate !== r.startDate ? ` to ${r.endDate}` : ""}` : "every week";
        console.log(
          `${r.id}  ${r.label}: ${r.weekdays.map((d) => WEEKDAYS[d]).join(" ")}, ${when}; ${r.backBy ? `back by ${r.backBy}` : "no time to be back"}, stay ${r.stayMinutes} min`,
        );
      }
      break;
    case "schedule-add": {
      const [label] = args;
      const days = flag(args, "--days");
      const stay = num(flag(args, "--stay"));
      if (!label || !days || stay == null) throw new Error('Usage: schedule-add "label" --days 1,2,3,4,5 [--back-by HH:MM] --stay N [--from YYYY-MM-DD] [--to YYYY-MM-DD]');
      const rule = await addRule({
        label,
        weekdays: days.split(",").map(Number),
        backBy: flag(args, "--back-by") ?? null,
        stayMinutes: stay,
        startDate: flag(args, "--from") ?? null,
        endDate: flag(args, "--to") ?? null,
      });
      console.log(`Added rule ${rule.id}: ${rule.label}.`);
      break;
    }
    case "schedule-remove": {
      const id = Number(args[0]);
      console.log((await removeRule(id)) ? `Removed rule ${id}.` : `No rule ${id}.`);
      break;
    }
    case "reach": {
      const date = args[0] ?? planningStartDate();
      const [{ rule, backBy, sunrise }, spotList, sightings] = await Promise.all([morningSchedule(date), listSpots(), loadSightings()]);
      console.log(
        `${date}: sunrise ${formatTime(sunrise, env.timezone)}; ${rule.label}, ${rule.backBy ? `back by ${rule.backBy}` : "no time to be back"}, stay ${rule.stayMinutes} min`,
      );
      const timings = [...spotList.map((s) => [s.name, s] as const), [STAY_IN, HOME_TIMING] as const];
      const sunUps = sunUpAt(sightings, timings.map(([name]) => name), date);
      for (const [name, timing] of timings) {
        const up = sunUps.get(name)!;
        const r = reachFor(up.at, rule, backBy, timing, env.timezone);
        console.log(
          `  ${r.status === "in_reach" ? "✓" : r.status === "too_far" ? "✗" : "?"} ${name}: sun up ${formatTime(up.at, env.timezone)} (${basisText(up)}); ${r.reason}`,
        );
      }
      break;
    }
    case "sun": {
      const [date, time] = args;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date ?? "")) throw new Error("Usage: sun YYYY-MM-DD HH:MM [--by|--after], or sun YYYY-MM-DD --clear");
      const clear = args.includes("--clear");
      await setOwnerSighting(date, clear ? null : time, args.includes("--by") ? "by" : args.includes("--after") ? "after" : "exact");
      const now = await sightingFor(date);
      console.log(`${date}: ${now ? sightingText(now) : "nothing on file."}`);
      break;
    }
    case "skyline": {
      const date = args[0] ?? planningStartDate();
      const sightings = await loadSightings();
      const places = [...new Set(sightings.map((s) => s.place))].sort();
      const sunUps = sunUpAt(sightings, places, date);
      console.log(`${date}: calculated sunrise ${formatTime(sunriseOn(date), env.timezone)}`);
      for (const place of places) {
        const mine = sightings.filter((s) => s.place === place);
        const count = (k: string) => mine.filter((s) => s.kind === k).length;
        const up = sunUps.get(place)!;
        console.log(
          `  ${place}: ${count("exact")} timed, ${count("by")} already up, ${count("after")} not yet; sun up ${formatTime(up.at, env.timezone)} (${basisText(up)}, skyline ${up.height.toFixed(2)}°)`,
        );
      }
      const checks = await sunChecks();
      const predicted = checks.filter((c) => c.basis !== "none");
      const off = (xs: number[]) => (xs.length ? median(xs.map(Math.abs)).toFixed(1) : "-");
      console.log(
        `Self-check: ${checks.length} timed mornings; calculated sunrise off by ${off(checks.map((c) => c.lateMinutes))} min (median); ` +
          `predictions from earlier mornings off by ${off(predicted.map((c) => c.errorMinutes))} min over ${predicted.length}.`,
      );
      break;
    }
    default:
      throw new Error("Commands: log, stayed-in, slept-in, add-spot, timing, spots, schedule, schedule-add, schedule-remove, reach, sun, skyline");
  }
  process.exit(0);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
