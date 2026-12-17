// The move-your-car map (src/server/map/): curbs from OSM, their schedules, the render, the Overpass cache and
// retries, the Slack upload, and the DM (text first, the map after it). No network: every outside call is injected.
import { describe, it, expect, vi, afterAll } from 'vitest';
import { mkdtempSync, readdirSync, rmSync, writeFileSync, mkdirSync, utimesSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const DATA = mkdtempSync(join(tmpdir(), 'sweeper-map-'));
process.env.SWEEPER_DATA_DIR = DATA;          // the Overpass disk cache and the (absent) slack-install.json
process.env.SLACK_BOT_TOKEN = 'xoxb-test';    // botToken()'s env fallback
afterAll(() => rmSync(DATA, { recursive: true, force: true }));

const { curbsNear, blockAround } = await import('../map/sides.js');
const { streetKey, sameAddress, scheduleCurbs, _resetScheduleCache } = await import('../map/schedule.js');
const { parseNearby, cellOf, fetchNearby, pruneDisk, _resetNearbyCache, CACHE_DIR } = await import('../map/nearby.js');
const { markOwn, buildMoveMap, bandCurbs, etInstant, startHour } = await import('../map/index.js');
const { moveMapSvg, svgToPng, offsetLine, COLORS, PALE } = await import('../map/render.js');
const { sendMoveDM, MAP_CAPTION, mapTitles } = await import('../map/dm.js');
const { postSlackDMWithImage } = await import('../integrations/slack.js');
const { crossSign } = await import('../integrations/overpass.js');
const { parseSweepFlags } = await import('../integrations/recollect.js');

const LAT = 42.39;
const N = 0.0002, S = -0.0002;
/** which curb (north / south) a curb's drawn line is on: its sign against a point north of its block */
const drawnSide = (c) => { const w = c.ways[0]; const mid = w.geom[Math.floor(w.geom.length / 2)];
  return crossSign(w.geom[0], w.geom.at(-1), { lat: mid.lat + 0.001, lng: mid.lng }) === w.sign ? 'north' : 'south'; };
/** each parity's nearest curb (curbs come nearest first) */
const nearestBy = (curbs) => { const o = {}; for (const c of curbs) o[c.parity] ??= c; return o; };

describe('sides: curbs per way', () => {
  // an east-west "Elm Street", two OSM ways meeting at -71.100, the second digitised WEST (reversed). Odd numbers on
  // the north curb, even on the south. The car just south of the street.
  const w1 = [{ lat: LAT, lng: -71.102 }, { lat: LAT, lng: -71.100 }];
  const w2 = [{ lat: LAT, lng: -71.098 }, { lat: LAT, lng: -71.100 }];
  const elmBuildings = [
    ...[1, 3, 5].map((num, i) => ({ num, street: 'Elm Street', lat: LAT + N, lng: -71.1015 + i * 0.0005 })),
    ...[7, 9].map((num, i) => ({ num, street: 'Elm Street', lat: LAT + N, lng: -71.0995 + i * 0.0006 })),
    ...[2, 4, 6].map((num, i) => ({ num, street: 'Elm Street', lat: LAT + S, lng: -71.1015 + i * 0.0005 })),
    ...[8, 10].map((num, i) => ({ num, street: 'Elm Street', lat: LAT + S, lng: -71.0995 + i * 0.0006 })),
  ];
  const car = { lat: LAT - 0.00005, lng: -71.0994 };
  const elm = () => curbsNear({ streets: [{ name: 'Elm Street', geom: w1 }, { name: 'Elm Street', geom: w2 }], buildings: elmBuildings, car });

  it('finds the odd curb north and the even curb south on a reversed way', () => {
    const byP = nearestBy(elm());
    expect(drawnSide(byP.odd)).toBe('north');
    expect(drawnSide(byP.even)).toBe('south');
    expect(byP.even.rep.num).toBe(8);          // -71.0995 south: nearest the car at -71.0994 (on the reversed way)
    expect(byP.odd.rep.num).toBe(7);
    expect(byP.even.distM).toBe(6);            // 0.00005 deg of latitude
  });

  it('a divided road: each carriageway, digitised in its travel direction, gets its own houses\' curb', () => {
    // undivided U1 runs east into X; there it splits: N1 eastbound X -> east (north side), S1 westbound east -> X
    const X = { lat: LAT, lng: -71.102 };
    const U1 = [{ lat: LAT, lng: -71.103 }, X];
    const N1 = [X, { lat: LAT + 0.00006, lng: -71.1015 }, { lat: LAT + 0.00006, lng: -71.097 }];
    const S1 = [{ lat: LAT - 0.00006, lng: -71.0975 }, { lat: LAT - 0.00006, lng: -71.1015 }, X];
    const bld = [
      ...[1, 3, 5, 7, 9].map((num, i) => ({ num, street: 'Elm Street', lat: LAT + 0.0003, lng: -71.1012 + i * 0.0008 })),
      ...[2, 4, 6, 8].map((num, i) => ({ num, street: 'Elm Street', lat: LAT - 0.0003, lng: -71.1012 + i * 0.0008 })),
    ];
    const curbs = curbsNear({ streets: [U1, N1, S1].map((geom) => ({ name: 'Elm Street', geom })), buildings: bld, car: { lat: LAT - 0.0002, lng: -71.1 } });
    const byP = nearestBy(curbs);
    expect(Object.keys(byP).sort()).toEqual(['even', 'odd']);
    expect(drawnSide(byP.odd)).toBe('north');
    expect(drawnSide(byP.even)).toBe('south');
    expect(byP.odd.ways[0].geom.every((p) => p.lat >= LAT)).toBe(true);    // on the north carriageway
    expect(byP.even.ways[0].geom.every((p) => p.lat <= LAT)).toBe(true);   // on the south one
  });

  it('a way whose own houses tie takes its side from the next way of the street', () => {
    // w2 (reversed) has one odd house north and one misnumbered even house north: a tie on its own
    const bld = [{ num: 1, street: 'Elm Street', lat: LAT + N, lng: -71.1015 }, { num: 2, street: 'Elm Street', lat: LAT + S, lng: -71.1015 },
      { num: 3, street: 'Elm Street', lat: LAT + N, lng: -71.0985 }, { num: 4, street: 'Elm Street', lat: LAT + N, lng: -71.0986 }];
    const odd = curbsNear({ streets: [{ name: 'Elm Street', geom: w1 }, { name: 'Elm Street', geom: w2 }], buildings: bld,
      car: { lat: LAT + 0.00005, lng: -71.0985 } }).find((c) => c.parity === 'odd');
    expect(odd.rep.num).toBe(3);               // only a decided side keeps #3 (a tie alone would drop it)
    expect(drawnSide(odd)).toBe('north');
  });

  it('leaves out a street whose numbers do not settle which side is odd', () => {
    const tie = [{ num: 1, street: 'Elm Street', lat: LAT + N, lng: -71.101 }, { num: 3, street: 'Elm Street', lat: LAT + S, lng: -71.101 }];
    expect(curbsNear({ streets: [{ name: 'Elm Street', geom: w1 }], buildings: tie, car })).toEqual([]);
  });

  it('a curb is its block: it stops at the junctions with other streets', () => {
    // Elm runs east through cross streets at -71.101 and -71.099; the even house at -71.1003 is on the middle block
    const elmLine = [-71.103, -71.101, -71.100, -71.099, -71.097].map((lng) => ({ lat: LAT, lng }));
    const cross = (lng) => ({ name: `Cross ${lng}`, geom: [{ lat: LAT - 0.001, lng }, { lat: LAT, lng }, { lat: LAT + 0.001, lng }] });
    const bld = [{ num: 2, street: 'Elm Street', lat: LAT + S, lng: -71.1003 }, { num: 1, street: 'Elm Street', lat: LAT + N, lng: -71.1003 }];
    const [c] = curbsNear({ streets: [{ name: 'Elm Street', geom: elmLine }, cross(-71.101), cross(-71.099)], buildings: bld,
      car: { lat: LAT - 0.0001, lng: -71.1003 } }).filter((x) => x.parity === 'even');
    const lngs = c.ways[0].geom.map((p) => p.lng);
    expect(Math.min(...lngs)).toBeCloseTo(-71.101, 6);
    expect(Math.max(...lngs)).toBeCloseTo(-71.099, 6);
  });

  it('gives every block of a side its own curb, each with its own address', () => {
    // two cross streets cut Elm into three blocks; even houses on the west and middle blocks, odd on the middle one
    const elmLine = [-71.103, -71.101, -71.100, -71.099, -71.097].map((lng) => ({ lat: LAT, lng }));
    const cross = (lng) => ({ name: `Cross ${lng}`, geom: [{ lat: LAT - 0.001, lng }, { lat: LAT, lng }, { lat: LAT + 0.001, lng }] });
    const bld = [2, 4].map((num, i) => ({ num, street: 'Elm Street', lat: LAT + S, lng: -71.1025 + i * 0.0002 }))
      .concat([6, 8].map((num, i) => ({ num, street: 'Elm Street', lat: LAT + S, lng: -71.1003 + i * 0.0002 })))
      .concat([{ num: 1, street: 'Elm Street', lat: LAT + N, lng: -71.1003 }, { num: 3, street: 'Elm Street', lat: LAT + N, lng: -71.1025 }]);
    const even = curbsNear({ streets: [{ name: 'Elm Street', geom: elmLine }, cross(-71.101), cross(-71.099)], buildings: bld,
      car: { lat: LAT - 0.0001, lng: -71.1003 } }).filter((c) => c.parity === 'even');
    expect(even.map((c) => c.rep.num)).toEqual([6, 4]);        // the middle block (by the car) first, then the west one
    expect(Math.max(...even[1].ways[0].geom.map((p) => p.lng))).toBeCloseTo(-71.101, 6);   // the west block ends at the cross street
  });

  it('caps a long block 120 m each way from the address', () => {
    const line = [{ lat: LAT, lng: -71.11 }, { lat: LAT, lng: -71.09 }];          // 1.6 km, no junctions
    const g = blockAround(line, { lat: LAT, lng: -71.1 }, 0, () => false);
    expect((g.at(-1).lng - g[0].lng) * 111320 * Math.cos(LAT * Math.PI / 180)).toBeCloseTo(240, 0);
  });

});

describe('schedule: Recollect per curb', () => {
  it('matches a suggestion only for the same number on the same street', () => {
    expect(streetKey('Elm Place')).toBe('elm pl');
    expect(sameAddress('22 Elm Pl, Somerville', 22, 'Elm Place')).toBe(true);
    expect(sameAddress('22 Elm St, Somerville', 22, 'Elm Place')).toBe(false);
    expect(sameAddress('24 Elm Pl, Somerville', 22, 'Elm Place')).toBe(false);
  });

  const curb = (street, parity, num) => ({ street, parity, rep: { num }, distM: 10, ways: [] });
  const ev = (day, name) => ({ day, flags: [{ name }] });

  it('falls back to the nearest same-parity number, skips fuzzy hits, counts from `from`, caches per address', async () => {
    _resetScheduleCache();
    const suggest = vi.fn(async (q) => {
      if (q === '20 Beech Street') return [{ name: '20 Beech Ave, Somerville', place_id: 'X' }];  // fuzzy: rejected
      if (q === '22 Beech Street') return [{ name: '22 Beech St, Somerville', place_id: 'B22' }];
      return [];
    });
    const events = vi.fn(async () => [ev('2026-07-01', 'Street Sweeping EVEN 8AM_12PM'), ev('2026-07-09', 'Street Sweeping EVEN 8AM_12PM'),
      ev('2026-07-02', 'Street Sweeping ODD 8AM_12PM'), ev('2026-08-10', 'Street Sweeping EVEN 8AM_12PM')]);
    const deps = { suggestAddress: suggest, fetchSweepEvents: events, parseSweepFlags };
    const [even, odd] = await scheduleCurbs([curb('Beech Street', 'even', 20), curb('Beech Street', 'odd', 21)],
      { today: '2026-07-01', from: '2026-07-02', deps });
    expect(even.place).toBe('22 Beech St, Somerville');
    expect(even.next.date).toBe('2026-07-09');       // the 07-01 sweep is before `from` (past noon)
    expect(even.status).toBe('known');
    expect(odd.status).toBe('unknown');               // no odd number near 21 is indexed
    expect(events.mock.calls[0].slice(1)).toEqual(['2026-07-01', '2026-08-15']);   // 45 days from today
    // the next day, a later window: from the cache (keyed by address), and an event past from + 30 does not count
    const calls = suggest.mock.calls.length;
    const [later] = await scheduleCurbs([curb('Beech Street', 'even', 20)], { today: '2026-07-10', from: '2026-07-10', deps });
    expect(suggest.mock.calls.length).toBe(calls);
    expect(later.next).toBe(null);                    // 08-10 is past 07-10 + 30
  });

  it('stops looking up when its signal is aborted', async () => {
    _resetScheduleCache();
    const ac = new AbortController();
    const suggest = vi.fn(async () => { ac.abort(new Error('budget')); return []; });
    await expect(scheduleCurbs([curb('Oak Street', 'odd', 1), curb('Ash Street', 'odd', 1)],
      { today: '2026-07-01', signal: ac.signal, deps: { suggestAddress: suggest, fetchSweepEvents: vi.fn(), parseSweepFlags } })).rejects.toThrow('budget');
    expect(suggest.mock.calls.length).toBeLessThanOrEqual(3);   // the three workers' first calls, then nothing
  });
});

describe('nearby: Overpass, its cell cache and retries', () => {
  const answer = {
    elements: [
      { type: 'way', id: 5, tags: { highway: 'residential', name: 'Elm Street' }, geometry: [{ lat: 1, lon: 2 }, { lat: 1, lon: 3 }] },
      { type: 'node', lat: 1.5, lon: 2.5, tags: { 'addr:housenumber': '7', 'addr:street': 'Elm Street' } },
      { type: 'way', tags: { highway: 'service' }, geometry: [{ lat: 1, lon: 2 }, { lat: 1, lon: 3 }] },
      { type: 'way', tags: { building: 'yes', 'addr:housenumber': '12A', 'addr:street': 'Elm Street' },
        geometry: [{ lat: 0, lon: 0 }, { lat: 0, lon: 2 }, { lat: 2, lon: 2 }, { lat: 2, lon: 0 }, { lat: 0, lon: 0 }] },
    ],
  };
  const res = (status, body) => ({ ok: status === 200, status, json: async () => body });

  it('parses streets, buildings and addressed centroids (a closed ring counts its first node once)', () => {
    const v = parseNearby(answer);
    expect(v.streets).toHaveLength(1);
    expect(v.buildings).toHaveLength(1);
    expect(v.streets[0].id).toBe(5);
    expect(v.addressed).toEqual([{ num: 7, street: 'Elm Street', lat: 1.5, lng: 2.5 }, { num: 12, street: 'Elm Street', lat: 1, lng: 1 }]);
  });

  it('retries a busy server with backoff, then caches the cell on disk', async () => {
    _resetNearbyCache();
    const fetch = vi.fn().mockResolvedValueOnce(res(502)).mockResolvedValueOnce(res(200, { remark: 'runtime error: open64', elements: [] }))
      .mockResolvedValueOnce(res(200, answer));
    const sleep = vi.fn(async () => {});
    const v = await fetchNearby(42.3851, -71.1079, { fetch, sleep });
    expect(v.streets).toHaveLength(1);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([5000, 15000]);
    expect(fetch.mock.calls.map((c) => new URL(c[0]).host)).toEqual(['overpass-api.de', 'overpass.private.coffee', 'overpass-api.de']);
    expect(readdirSync(CACHE_DIR)).toContain(`${cellOf(42.3851, -71.1079).key}.json`);
    // a car elsewhere in the same cell: from disk, no fetch (the memory cache cleared first)
    _resetNearbyCache();
    const again = vi.fn();
    expect((await fetchNearby(42.3849, -71.1081, { fetch: again, sleep })).streets).toHaveLength(1);
    expect(again).not.toHaveBeenCalled();
  });

  it('gives up after three tries, caching nothing', async () => {
    _resetNearbyCache();
    const fetch = vi.fn(async () => res(502));
    await expect(fetchNearby(40.0001, -70.0001, { fetch, sleep: async () => {} })).rejects.toThrow(/502/);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(readdirSync(CACHE_DIR)).not.toContain(`${cellOf(40.0001, -70.0001).key}.json`);
  });

  it('stops retrying once its signal is aborted', async () => {
    _resetNearbyCache();
    const ac = new AbortController();
    const fetch = vi.fn(async () => res(502));
    const sleep = vi.fn(async () => { ac.abort(new Error('budget')); });
    await expect(fetchNearby(41.0001, -70.0001, { fetch, sleep, signal: ac.signal })).rejects.toThrow('budget');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('deletes cache files past 30 days, at most once a day', () => {
    _resetNearbyCache();
    mkdirSync(CACHE_DIR, { recursive: true });
    const old = join(CACHE_DIR, '1.000,1.000.json'), fresh = join(CACHE_DIR, '2.000,2.000.json');
    writeFileSync(old, '{}'); writeFileSync(fresh, '{}');
    const t = (Date.now() - 31 * 86400000) / 1000;
    utimesSync(old, t, t);
    expect(pruneDisk()).toBe(1);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    writeFileSync(old, '{}'); utimesSync(old, t, t);
    expect(pruneDisk()).toBe(0);                      // not again the same day
  });
});

describe('picks, render and the whole map', () => {
  const sched = (street, parity, status, distM, date = null) => ({ street, parity, status, distM, next: date ? { date } : null, rep: { num: 1 }, ways: [] });

  it('bands: red within 48 h of the 8 AM start, yellow the earliest date after, green later or none, grey unknown', () => {
    const now = new Date('2026-07-01T16:00:00Z');   // noon EDT
    const at = (date, time = '8:00 AM - 12:00 PM') => ({ date, time });
    const c = (next, status = 'known') => ({ street: 'S', parity: 'odd', distM: 1, rep: { num: 1 }, ways: [], status, next });
    const { curbs, nextUp } = bandCurbs([c(at('2026-07-03')), c(at('2026-07-04')), c(at('2026-07-09')), c(at('2026-07-04')), c(null), c(null, 'unknown')], now);
    expect(curbs.map((x) => x.band)).toEqual(['sweep', 'next', 'later', 'next', 'later', 'unknown']);   // 07-03 8 AM is 44 h away
    expect(nextUp).toBe('2026-07-04');
    expect(bandCurbs([c(at('2026-07-03', '10:00 AM - 12:00 PM'))], now).curbs[0].band).toBe('sweep');   // 46 h
    expect(bandCurbs([c(at('2026-07-03', '1:00 PM - 3:00 PM'))], now).curbs[0].band).toBe('next');      // 49 h: the start hour counts
    expect(bandCurbs([c(null)], now).nextUp).toBe(null);
  });

  it('places a sweep\'s start in Eastern time, summer or winter', () => {
    expect(etInstant('2026-12-25', 8).toISOString()).toBe('2026-12-25T13:00:00.000Z');
    expect(etInstant('2026-07-03', 8).toISOString()).toBe('2026-07-03T12:00:00.000Z');
    expect([startHour('8:00 AM - 12:00 PM'), startHour('12:00 PM - 2:00 PM'), startHour('?')]).toEqual([8, 12, 8]);
  });

  it('marks only the nearest block of the car\'s street and side as its own', () => {
    const near = sched('Elm Street', 'even', 'sweep', 5), far = sched('Elm Street', 'even', 'clear', 60), odd = sched('Elm Street', 'odd', 'clear', 5);
    expect(markOwn([far, near, odd], { carStreet: 'Elm Street', carSide: 'even' }).map((c) => c.own)).toEqual([false, true, false]);
    expect(markOwn([near], {}).map((c) => c.own)).toEqual([false]);
  });

  it('offsets to the left of the direction of travel (+) in screen terms', () => {
    // eastward in px is +x; north (left of east) is up, which is -y on screen
    expect(offsetLine([[0, 0], [10, 0]], 5)[0][1]).toBeCloseTo(-5);
  });

  it('builds a PNG from injected OSM and schedules, the car\'s curb bold', async () => {
    const w = [{ lat: LAT, lng: -71.102 }, { lat: LAT, lng: -71.098 }];
    const bld = [1, 3, 5].map((num, i) => ({ num, street: 'Elm Street', lat: LAT + N, lng: -71.101 + i * 0.001 }))
      .concat([2, 4, 6].map((num, i) => ({ num, street: 'Elm Street', lat: LAT + S, lng: -71.101 + i * 0.001 })));
    const near = { streets: [{ name: 'Elm Street', geom: w }], buildings: [], addressed: bld };
    // even sweeps tomorrow morning (red), odd has nothing scheduled (green)
    const scheduleCurbs = vi.fn(async (curbs) => curbs.map((c) => ({ ...c, status: 'known',
      next: c.parity === 'even' ? { date: '2026-07-02', time: '8:00 AM - 12:00 PM' } : null })));
    const r = await buildMoveMap({ lat: LAT - 0.00005, lng: -71.1, todayET: '2026-07-01', pastNoon: true, carStreet: 'Elm Street', carSide: 'even', title: 'T', now: new Date('2026-07-01T16:00:00Z') },
      { fetchNearby: async () => near, scheduleCurbs });
    expect(scheduleCurbs.mock.calls[0][1]).toMatchObject({ today: '2026-07-01', from: '2026-07-02' });
    // the car's curb (even, red) bold in the full colour; the other side in the pale one
    // (curbs are <path>s; the legend's swatches are <line>s in the same colours)
    const curbPath = (col, w) => new RegExp(`<path [^>]*stroke="${col}" stroke-width="${w}"`).test(r.svg);
    expect(curbPath(COLORS.sweep, 7)).toBe(true);
    expect(curbPath(PALE.later, 5)).toBe(true);
    expect(curbPath(COLORS.later, 7)).toBe(false);
    expect([...r.png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(r.curbs.filter((c) => c.own).map((c) => c.parity)).toEqual(['even']);
    expect(r.svg).toContain('OpenStreetMap contributors');
  });

  it('escapes street names in the SVG', async () => {
    const svg = moveMapSvg({ car: { lat: LAT, lng: -71.1 }, streets: [{ name: 'A & <B>', geom: [{ lat: LAT, lng: -71.101 }, { lat: LAT, lng: -71.099 }] }], buildings: [], curbs: [] });
    expect(svg).not.toContain('<B>');
    expect(Buffer.isBuffer(await svgToPng(svg))).toBe(true);
  });
});

describe('the DM: text first, then the map under it', () => {
  const out = Object.defineProperty({ sub_id: 's1', slack_user_id: 'U1', vehicle_name: 'Kittla', car_side: 'even' }, 'loc',
    { value: { lat: LAT, lng: -71.1, street: 'Elm Street' }, enumerable: false });
  const base = { out, text: ':broom: *Move to ODD by Wed night.*', event: { date: '2026-07-03', time: '8:00 AM - 12:00 PM' }, todayET: '2026-07-01', pastNoon: true };
  const map = { png: Buffer.from('png') };

  it('sends the DM as before, then the map with its caption', async () => {
    const order = [];
    const postSlackDM = vi.fn(async () => { order.push('text'); return { ok: true }; });
    const postSlackDMWithImage = vi.fn(async () => { order.push('map'); return { ok: true }; });
    const buildMoveMap = vi.fn(async () => map);
    const r = await sendMoveDM({ ...base, carStreet: 'Elm St' }, { enabled: true, buildMoveMap, postSlackDMWithImage, postSlackDM });
    expect(r).toEqual({ ok: true, error: null, map: true, map_error: null });
    expect(order).toEqual(['text', 'map']);
    expect(postSlackDM).toHaveBeenCalledWith('U1', base.text);
    const [user, text, png] = postSlackDMWithImage.mock.calls[0];
    expect(user).toBe('U1');
    expect(text).toBe(MAP_CAPTION);
    expect(png).toBe(map.png);
    expect(buildMoveMap.mock.calls[0][0]).toMatchObject({ pastNoon: true, carStreet: 'Elm St', carSide: 'even', title: 'Where to move Kittla' });
  });

  for (const [why, deps] of [
    ['the upload fails', { buildMoveMap: async () => map, postSlackDMWithImage: async () => ({ ok: false, error: 'missing_scope' }) }],
    ['the map throws', { buildMoveMap: async () => { throw new Error('Overpass 502'); }, postSlackDMWithImage: vi.fn() }],
    ['the map ignores its budget', { buildMoveMap: () => new Promise(() => {}), postSlackDMWithImage: vi.fn(), budgetMs: 20 }],
  ]) {
    it(`still reports the DM sent when ${why}`, async () => {
      const postSlackDM = vi.fn(async () => ({ ok: true }));
      const r = await sendMoveDM(base, { enabled: true, postSlackDM, ...deps });
      expect(postSlackDM).toHaveBeenCalledTimes(1);
      expect(r).toMatchObject({ ok: true, map: false });
      expect(r.map_error).toBeTruthy();
    });
  }

  it('aborts the map\'s own work at the budget', async () => {
    let seen;
    const buildMoveMap = vi.fn(({ signal }) => { seen = signal; return new Promise(() => {}); });
    await sendMoveDM(base, { enabled: true, budgetMs: 20, buildMoveMap, postSlackDM: async () => ({ ok: true }), postSlackDMWithImage: vi.fn() });
    expect(seen.aborted).toBe(true);
  });

  it('sends no map when the DM failed, when off (SWEEPER_MOVE_MAP=0, as in these tests), or without a location', async () => {
    const buildMoveMap = vi.fn();
    const failed = await sendMoveDM(base, { enabled: true, buildMoveMap, postSlackDM: async () => ({ ok: false, error: 'channel_not_found' }) });
    expect(failed).toMatchObject({ ok: false, error: 'channel_not_found', map: false });
    await sendMoveDM(base, { buildMoveMap, postSlackDM: async () => ({ ok: true }) });                 // env: off
    await sendMoveDM({ ...base, out: { slack_user_id: 'U1' } }, { enabled: true, buildMoveMap, postSlackDM: async () => ({ ok: true }) });
    expect(buildMoveMap).not.toHaveBeenCalled();
  });

  it('titles read right', () => {
    expect(mapTitles('Kittla', { date: '2026-07-01', time: '8:00 AM - 12:00 PM' }, '2026-07-01').subtitle).toBe('Your curb sweeps today, 8:00 AM - 12:00 PM. Your curb is the bold one.');
    expect(mapTitles('Kittla', null, '2026-07-01').title).toBe('Where to move Kittla');
  });
});

describe('postSlackDMWithImage: Slack\'s external upload', () => {
  const ok = (body) => ({ ok: true, status: 200, json: async () => ({ ok: true, ...body }) });

  it('opens the DM, uploads, and shares the file with the text as its comment', async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(ok({ channel: { id: 'D123' } }))
      .mockResolvedValueOnce(ok({ upload_url: 'https://files.slack.com/upload/v1/x', file_id: 'F9' }))
      .mockResolvedValueOnce({ ok: true, status: 200 })
      .mockResolvedValueOnce(ok({}));
    const r = await postSlackDMWithImage('U1', '*hi*', Buffer.from('png'), { fetcher, title: 'Where to move' });
    expect(r).toEqual({ ok: true });
    expect(fetcher.mock.calls.map((c) => c[0])).toEqual(['https://slack.com/api/conversations.open',
      'https://slack.com/api/files.getUploadURLExternal', 'https://files.slack.com/upload/v1/x', 'https://slack.com/api/files.completeUploadExternal']);
    const done = Object.fromEntries(fetcher.mock.calls[3][1].body);
    expect(done.channel_id).toBe('D123');
    expect(done.initial_comment).toBe('*hi*');
    expect(JSON.parse(done.files)).toEqual([{ id: 'F9', title: 'Where to move' }]);
    expect(fetcher.mock.calls[0][1].headers.Authorization).toBe('Bearer xoxb-test');
    expect(fetcher.mock.calls[2][1].headers.Authorization).toBeUndefined();   // the token never goes to the upload host
  });

  it('reports a refused call and a network error without throwing', async () => {
    const refused = vi.fn().mockResolvedValueOnce(ok({ channel: { id: 'D1' } }))
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ ok: false, error: 'missing_scope' }) });
    expect(await postSlackDMWithImage('U1', 't', Buffer.from('p'), { fetcher: refused })).toEqual({ ok: false, error: 'files.getUploadURLExternal: missing_scope' });
    const down = vi.fn(async () => { throw new Error('ECONNRESET'); });
    expect((await postSlackDMWithImage('U1', 't', Buffer.from('p'), { fetcher: down })).ok).toBe(false);
  });
});
