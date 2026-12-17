// A move-your-car DM and its map (VoX 2026-12-17). The DM's text goes first, through postSlackDM exactly as before
// this feature: its result is what the cron's dedup and persistence see, so the map can neither lose the reminder
// nor send it twice nor hold it back. Then, best effort, a second message right under it: the PNG with the nearby
// clear curbs as a numbered list matching the map's badges.
//
// Why not one message: files.completeUploadExternal can answer ok before the share has happened, so a reminder
// carried as an upload's comment could be lost with ok:true (review 12-17). A failed map is logged and skipped.
// The map's build is aborted past MAP_BUDGET_MS. SWEEPER_MOVE_MAP=0 turns it off.
import { buildMoveMap } from './index.js';
import { postSlackDM, postSlackDMWithImage, escapeSlack } from '../integrations/slack.js';
import { formatDay } from '../notifications/planner.js';

export const MAP_BUDGET_MS = 150000;   // Overpass's three tries (~2.5 min worst) are inside it; cached cells take < 1 s

export const mapEnabled = () => process.env.SWEEPER_MOVE_MAP !== '0';

/** the map message's text */
export function picksBlock(lines) {
  if (!lines.length) return '*No clear curb nearby* (green = no sweeping for 5+ days, red = today or tomorrow).';
  return `*Clear curbs nearby* (numbered on the map):\n${lines.map(escapeSlack).join('\n')}`;
}

/** the map's title and subtitle for a DM about `event` ({ date, time }) on the car's curb */
export function mapTitles(vehicleName, event, todayET) {
  const title = `Where to move ${vehicleName || 'the car'}`;
  if (!event?.date) return { title, subtitle: 'Curbs near the car, coloured by their next sweep.' };
  const when = event.date === todayET ? 'today' : formatDay(event.date);
  return { title, subtitle: `Your curb sweeps ${when}${event.time ? `, ${event.time}` : ''}. Numbered: the nearest clear curbs.` };
}

/**
 * out: the cron's per-car result (out.loc is { lat, lng, street }, non-enumerable; out.car_side), text: the DM,
 * event: the sweep the DM is about, pastNoon: today's sweep is over.
 * -> { ok, error } of the text DM, plus map (true: the map message went out) and map_error
 */
export async function sendMoveDM({ out, text, event, todayET, pastNoon, carStreet = null }, deps = {}) {
  const D = { buildMoveMap, postSlackDM, postSlackDMWithImage, enabled: mapEnabled(), budgetMs: MAP_BUDGET_MS, ...deps };
  const dm = await D.postSlackDM(out.slack_user_id, text);
  const res = { ok: !!dm.ok, error: dm.error || null, map: false, map_error: null };
  if (!dm.ok || !D.enabled || !out?.loc || !Number.isFinite(out.loc.lat) || !Number.isFinite(out.loc.lng)) return res;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error(`map took over ${D.budgetMs / 1000} s`)), D.budgetMs);
  try {
    const { title, subtitle } = mapTitles(out.vehicle_name, event, todayET);
    const map = await Promise.race([
      D.buildMoveMap({ lat: out.loc.lat, lng: out.loc.lng, todayET, pastNoon: !!pastNoon,
        carStreet: carStreet || out.loc.street || null, carSide: out.car_side || null, title, subtitle, signal: ac.signal }),
      // a build that ignores the signal still cannot hold the cron past the budget
      new Promise((_, rej) => ac.signal.addEventListener('abort', () => rej(ac.signal.reason), { once: true })),
    ]);
    const r = await D.postSlackDMWithImage(out.slack_user_id, picksBlock(map.lines), map.png, { filename: 'where-to-move.png', title });
    if (r.ok) res.map = true; else res.map_error = r.error || 'upload failed';
  } catch (e) {
    res.map_error = e?.message || String(e);
  } finally {
    clearTimeout(timer);
  }
  if (res.map_error) console.warn(`[map] sub ${out.sub_id}: no map: ${res.map_error}`);
  return res;
}
