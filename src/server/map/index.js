// The move-your-car map (VoX 2026-12-17): where the car is, and the nearby curbs it could move to, coloured by their
// next sweep, as a PNG for the DM, the car's own curb bold. map/nearby.js (OSM), map/sides.js (curbs),
// map/schedule.js (Recollect), map/render.js (SVG -> PNG). Any failure throws: the caller sends the text DM alone.
import { fetchNearby } from './nearby.js';
import { curbsNear } from './sides.js';
import { scheduleCurbs, addDays } from './schedule.js';
import { moveMapSvg, svgToPng } from './render.js';
import { formatDay } from '../notifications/planner.js';

export const MAP_R = 174;   // metres each way from the car (VoX 12-17: 200 zoomed in ~15%)
export const LOOKUPS = 48;   // the nearest curbs given a schedule (the rest are not drawn); each address cached a week

const ET_HOUR = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: '2-digit', hour12: false });
/** the instant of hour h, Eastern time, on the date YYYY-MM-DD (EST or EDT, whichever that day has) */
export function etInstant(date, h) {
  const hh = String(h).padStart(2, '0');
  for (const off of ['-05:00', '-04:00']) {
    const d = new Date(`${date}T${hh}:00:00${off}`);
    if (parseInt(ET_HOUR.format(d), 10) % 24 === h) return d;
  }
  return new Date(`${date}T${hh}:00:00-05:00`);
}
/** a sweep's start hour from Recollect's '8:00 AM - 12:00 PM' (8 if it does not say) */
export function startHour(time) {
  const m = /^(\d{1,2}):\d\d\s*(AM|PM)/i.exec(time || '');
  if (!m) return 8;
  return (parseInt(m[1], 10) % 12) + (m[2].toUpperCase() === 'PM' ? 12 : 0);
}

/**
 * the curbs' colour bands (VoX 12-17): 'sweep' (red) when the next sweep starts within 48 hours of now (one under way
 * counts), 'next' (yellow) for the curbs whose next sweep is the earliest date after those, 'later' (green) for the
 * rest and for no sweep in the next 30 days, 'unknown' (grey) where Recollect knows no house. -> { curbs (with band),
 * nextUp (yellow's date, or null) }
 */
export function bandCurbs(scheduled, now = new Date()) {
  const soon = (c) => !!c.next && (etInstant(c.next.date, startHour(c.next.time)) - now) / 3.6e6 <= 48;
  const rest = scheduled.filter((c) => c.status !== 'unknown' && c.next && !soon(c));
  const nextUp = rest.reduce((m, c) => (m === null || c.next.date < m ? c.next.date : m), null);
  const band = (c) => (c.status === 'unknown' ? 'unknown' : soon(c) ? 'sweep' : c.next && c.next.date === nextUp ? 'next' : 'later');
  return { curbs: scheduled.map((c) => ({ ...c, band: band(c) })), nextUp };
}

/** the curbs with own: true on the car's curb, the nearest block of its street and side (drawn bold) */
export function markOwn(scheduled, { carStreet = null, carSide = null } = {}) {
  const mine = carStreet ? scheduled.filter((c) => c.street === carStreet && c.parity === carSide) : [];
  const ownCurb = mine.length ? mine.reduce((a, b) => (b.distM < a.distM ? b : a)) : null;
  return scheduled.map((c) => ({ ...c, own: c === ownCurb }));
}

/**
 * { lat, lng, todayET, pastNoon (the cron's noon / evening runs), carStreet, carSide (the car's own curb, left out of the
 *   curb, drawn bold), title, subtitle, signal (stops Overpass and Recollect: the DM's budget) } -> { png (Buffer), svg, curbs }
 * deps: injectable for tests ({ fetchNearby, scheduleCurbs, svgToPng })
 */
export async function buildMoveMap({ lat, lng, todayET, pastNoon = false, carStreet = null, carSide = null, title = '', subtitle = '', signal, now = new Date() }, deps = {}) {
  const D = { fetchNearby, scheduleCurbs, svgToPng, ...deps };
  const near = await D.fetchNearby(lat, lng, { signal });
  const car = { lat, lng };
  const curbs = curbsNear({ streets: near.streets, buildings: near.addressed, car });
  if (!curbs.length) throw new Error('no curbs with OSM house numbers near the car');
  // after noon the day's 8 AM - 12 PM sweep is over: a curb swept today is clear until its next one
  const scheduled = await D.scheduleCurbs(curbs, { today: todayET, from: pastNoon ? addDays(todayET, 1) : todayET, limit: LOOKUPS, signal });
  const { curbs: banded, nextUp } = bandCurbs(scheduled, now);
  const drawn = markOwn(banded, { carStreet, carSide });
  const nextLabel = nextUp ? `next sweep, ${formatDay(nextUp)}` : 'the next sweep after that';
  // no title bar on the image (VoX 12-17); the title stays the Slack file's name (dm.js)
  const svg = moveMapSvg({ car, R: MAP_R, streets: near.streets, buildings: near.buildings, curbs: drawn, nextLabel });
  signal?.throwIfAborted();
  return { png: await D.svgToPng(svg), svg, curbs: drawn };
}
