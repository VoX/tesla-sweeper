// A move-your-car DM with the map (VoX 2026-12-17): the DM's text, then the nearby clear curbs as a numbered list
// that matches the map's badges, with the PNG in the same message. Any failure (Overpass busy past its budget, no
// curbs with house numbers, Slack refusing the upload) sends the text alone, as before this feature: the map is
// extra, the DM is the product. SWEEPER_MOVE_MAP=0 turns it off.
import { buildMoveMap, MAP_R } from './index.js';
import { postSlackDM, postSlackDMWithImage, escapeSlack } from '../integrations/slack.js';
import { formatDay } from '../notifications/planner.js';

export const MAP_BUDGET_MS = 150000;   // Overpass's three tries (~2.5 min worst) are inside it; cached cells take < 1 s

export const mapEnabled = () => process.env.SWEEPER_MOVE_MAP !== '0';

function withTimeout(p, ms) {
  let t;
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`map took over ${ms / 1000} s`)), ms); })])
    .finally(() => clearTimeout(t));
}

/** the list under the DM's text */
export function picksBlock(lines) {
  if (!lines.length) return `*No clear curb within ${MAP_R} m* (map below: green = no sweeping for 5+ days).`;
  return `*Clear curbs nearby* (numbered on the map below):\n${lines.map(escapeSlack).join('\n')}`;
}

/** the map's title and subtitle for a DM about `event` ({ date, time }) on the car's curb */
export function mapTitles(vehicleName, event, todayET) {
  const title = `Where to move ${vehicleName || 'the car'}`;
  if (!event?.date) return { title, subtitle: 'Curbs near the car, coloured by their next sweep.' };
  const when = event.date === todayET ? 'today' : formatDay(event.date);
  return { title, subtitle: `Your curb sweeps ${when}${event.time ? `, ${event.time}` : ''}. Numbered: the nearest clear curbs.` };
}

/**
 * out: the cron's per-car result (out.loc is { lat, lng, street }, non-enumerable; out.car_side), text: the DM as
 * formatted today, event: the sweep the DM is about, pastNoon: the noon / evening runs (today's sweep is over).
 * -> { ok, error, map: true | false, map_error }
 */
export async function sendMoveDM({ out, text, event, todayET, pastNoon }, deps = {}) {
  const D = { buildMoveMap, postSlackDM, postSlackDMWithImage, enabled: mapEnabled(), budgetMs: MAP_BUDGET_MS, ...deps };
  let map_error = null;
  if (D.enabled && out?.loc && Number.isFinite(out.loc.lat) && Number.isFinite(out.loc.lng)) {
    try {
      const { title, subtitle } = mapTitles(out.vehicle_name, event, todayET);
      const map = await withTimeout(D.buildMoveMap({
        lat: out.loc.lat, lng: out.loc.lng, todayET, pastNoon: !!pastNoon,
        carStreet: out.loc.street || null, carSide: out.car_side || null, title, subtitle,
      }), D.budgetMs);
      const r = await D.postSlackDMWithImage(out.slack_user_id, `${text}\n\n${picksBlock(map.lines)}`, map.png,
        { filename: 'where-to-move.png', title });
      if (r.ok) return { ok: true, error: null, map: true, map_error: null };
      map_error = r.error || 'upload failed';
    } catch (e) {
      map_error = e?.message || String(e);
    }
    console.warn(`[map] sub ${out.sub_id}: sending the DM without the map: ${map_error}`);
  }
  const dm = await D.postSlackDM(out.slack_user_id, text);
  return { ok: !!dm.ok, error: dm.error || null, map: false, map_error };
}
