// Side detection (integrations/overpass.js): sideFromData is pure (the car's side of the nearest named street, voted
// by that street's house numbers); whichSide gets its data from map/nearby.js's per-cell cache (Overpass on a miss).
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const DATA = mkdtempSync(join(tmpdir(), 'sweeper-side-'));
process.env.SWEEPER_DATA_DIR = DATA;
afterAll(() => rmSync(DATA, { recursive: true, force: true }));

const { whichSide, sideFromData } = await import('../integrations/overpass.js');
const { _resetNearbyCache } = await import('../map/nearby.js');

const realFetch = globalThis.fetch;
beforeEach(() => { globalThis.fetch = vi.fn(); _resetNearbyCache(); });
afterEach(() => { globalThis.fetch = realFetch; vi.restoreAllMocks(); });

// Harvard St runs north along lng -71.108; even numbers on its east side (right of north), odd on the west
const street = { name: 'Harvard St', id: 7, geom: [{ lat: 42.385, lng: -71.108 }, { lat: 42.386, lng: -71.108 }] };
const house = (num, side, lat = 42.3855) => ({ num, street: 'Harvard St', lat, lng: side === 'east' ? -71.1079 : -71.1081 });
const near = { streets: [street], addressed: [house(12, 'east'), house(14, 'east', 42.3856), house(13, 'west'), house(15, 'west', 42.3856)] };

describe('sideFromData', () => {
  it('puts a car on the east curb on the even side, with the houses beside and across it', () => {
    const r = sideFromData(near, 42.38552, -71.10795);
    expect(r).toMatchObject({ side: 'even', road_name: 'Harvard St', car_house_number: 12, opposite_house_number: 13, buildings_seen: 4, way_id: 7 });
    expect(r.side_parity).toEqual({ left_even: 0, left_odd: 2, right_even: 2, right_odd: 0 });
  });

  it('puts a car on the west curb on the odd side', () => {
    expect(sideFromData(near, 42.38552, -71.10805).side).toBe('odd');
  });

  it('ignores houses on other streets and past 80 m, and reads a tie as unknown', () => {
    const other = { ...house(2, 'west'), street: 'Elm St' };
    const far = house(3, 'east', 42.3875);       // ~220 m north of the car's foot
    const r = sideFromData({ streets: [street], addressed: [house(12, 'east'), house(13, 'east'), other, far] }, 42.38552, -71.10795);
    expect(r.buildings_seen).toBe(2);
    expect(r.side).toBe('unknown');               // one even and one odd on the same side: no vote wins
  });

  it('finds no road past 50 m', () => {
    expect(sideFromData(near, 42.38552, -71.1072).side).toBe('unknown');   // ~66 m east of the street
    expect(sideFromData({ streets: [], addressed: [] }, 42.38552, -71.10795)).toMatchObject({ side: 'unknown', error: 'no nearby roads in OSM' });
  });
});

describe('whichSide on the cell cache', () => {
  const overpassAnswer = { ok: true, status: 200, json: async () => ({ elements: [
    { type: 'way', id: 7, tags: { highway: 'residential', name: 'Harvard St' }, geometry: [{ lat: 42.385, lon: -71.108 }, { lat: 42.386, lon: -71.108 }] },
    { type: 'node', lat: 42.3855, lon: -71.1079, tags: { 'addr:housenumber': '12', 'addr:street': 'Harvard St' } },
    { type: 'node', lat: 42.3855, lon: -71.1081, tags: { 'addr:housenumber': '13', 'addr:street': 'Harvard St' } },
  ] }) };

  it('asks Overpass once for a cell, then answers from the cache (address points count)', async () => {
    globalThis.fetch.mockResolvedValueOnce(overpassAnswer);
    expect((await whichSide(42.38552, -71.10795)).side).toBe('even');
    expect((await whichSide(42.38553, -71.10805)).side).toBe('odd');    // the same cell (42.386, -71.108), the other curb
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('throws when Overpass fails and nothing is cached (check.js then falls back), within its signal', async () => {
    globalThis.fetch.mockResolvedValue({ ok: false, status: 502, json: async () => ({}) });
    const ac = new AbortController();
    setTimeout(() => ac.abort(new Error('side budget')), 50);
    const t0 = Date.now();
    await expect(whichSide(40.0001, -73.0001, { signal: ac.signal })).rejects.toThrow('side budget');
    expect(Date.now() - t0).toBeLessThan(2000);   // the 5 s backoff after the first 502 is cut short
  });
});
